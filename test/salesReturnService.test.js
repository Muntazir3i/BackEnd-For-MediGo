import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let db;
let invoiceService;
let returnService;
let inventoryItemId;
let looseItemId;
let tempDir;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'medigo-return-test-'));
  process.env.DB_PATH = path.join(tempDir, 'test.db');
  vi.resetModules();

  db = (await import('../src/db/billPayment.js')).default;
  await import('../src/setup/createInventorySchema.js');
  await import('../src/setup/createSettingsSchema.js');
  await import('../src/setup/createSalesReturnSchema.js');

  const product = db.prepare(`
    INSERT INTO products (
      name, normalizedName, category, manufacturer,
      defaultPurchasePrice, defaultMrp, defaultSellingPrice,
      discount, gstPercentage, drugSchedule, isActive
    ) VALUES ('Return Test Tablet', 'return test tablet', 'Tablet', 'Test Pharma', 10, 20, 20, 0, 12, NULL, 1)
  `).run();

  const inventory = db.prepare(`
    INSERT INTO inventory_items (
      productId, batchNumber, batchKey, expiryDate, quantity,
      purchasePrice, mrp, sellingPrice, discount, gstPercentage,
      unitsPerPack, unitLabel, isActive
    ) VALUES (?, 'RET-BATCH', 'ret-batch', '2028-12-31', 10, 10, 20, 20, 0, 12, 1, 'PACK', 1)
  `).run(product.lastInsertRowid);

  inventoryItemId = Number(inventory.lastInsertRowid);

  const looseProduct = db.prepare(`
    INSERT INTO products (
      name, normalizedName, category, manufacturer,
      defaultPurchasePrice, defaultMrp, defaultSellingPrice,
      discount, gstPercentage, drugSchedule, isActive
    ) VALUES ('Loose Return Tablet', 'loose return tablet', 'Tablet', 'Test Pharma', 10, 20, 20, 0, 0, NULL, 1)
  `).run();

  const looseInventory = db.prepare(`
    INSERT INTO inventory_items (
      productId, batchNumber, batchKey, expiryDate, quantity,
      purchasePrice, mrp, sellingPrice, discount, gstPercentage,
      unitsPerPack, unitLabel, isActive
    ) VALUES (?, 'LOOSE-BATCH', 'loose-batch', '2028-12-31', 10, 10, 20, 20, 0, 0, 10, 'TABLET', 1)
  `).run(looseProduct.lastInsertRowid);

  looseItemId = Number(looseInventory.lastInsertRowid);

  invoiceService = await import('../src/services/salesInvoiceService.js');
  returnService = await import('../src/services/salesReturnService.js');
});

beforeEach(() => {
  db.exec(`
    DELETE FROM sales_return_items;
    DELETE FROM sales_returns;
    DELETE FROM invoice_items;
    DELETE FROM invoices;
    DELETE FROM stock_movements;
    UPDATE inventory_items SET quantity = 10;
  `);
});

afterAll(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

function createInvoice(overrides = {}) {
  return invoiceService.createSaleInvoice({
    invoiceNumber: `RET-INV-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    customer: { name: 'Return Test Customer', phone: '9999999999' },
    items: [{
      inventoryItemId,
      qty: 2,
      saleUnit: 'PACK',
      unitsPerPack: 1,
      price: 20,
      discount: 10,
      gstPercentage: 12,
    }],
    status: 'completed',
    ...overrides,
  }).invoice;
}

function stock(inventoryItemIdToRead = inventoryItemId) {
  return db.prepare('SELECT quantity FROM inventory_items WHERE id = ?').get(inventoryItemIdToRead).quantity;
}

describe('sales return service', () => {
  it('returns a partial quantity, recalculates totals and restocks', () => {
    const invoice = createInvoice();
    const item = invoice.items[0];

    expect(stock()).toBe(8);

    const salesReturn = returnService.createSalesReturn({
      invoiceId: invoice.id,
      date: '2025-07-20T12:00:00.000Z',
      reason: 'Customer returned one pack',
      refundMethod: 'cash',
      items: [{ invoiceItemId: item.invoiceItemId, qty: 1, restock: true }],
    });

    expect(salesReturn.returnNumber).toMatch(/^RET-\d{6}$/);
    expect(salesReturn.invoiceId).toBe(invoice.id);
    expect(salesReturn.date).toBe('2025-07-20T12:00:00.000Z');
    expect(salesReturn.subtotal).toBe(20);
    expect(salesReturn.totalDiscount).toBe(2);
    expect(salesReturn.totalGst).toBe(2.16);
    expect(salesReturn.total).toBe(20.16);
    expect(salesReturn.refundAmount).toBe(20.16);
    expect(salesReturn.items[0].restock).toBe(true);

    expect(stock()).toBe(9);
  });

  it('records a damaged return without changing stock', () => {
    const invoice = createInvoice();
    const item = invoice.items[0];

    const salesReturn = returnService.createSalesReturn({
      invoiceId: invoice.id,
      refundMethod: 'upi',
      items: [{ invoiceItemId: item.invoiceItemId, qty: 1, restock: false }],
    });

    expect(salesReturn.items[0].restock).toBe(false);
    expect(stock()).toBe(8);
  });

  it('rejects returning more than the remaining quantity', () => {
    const invoice = createInvoice();
    const item = invoice.items[0];

    expect(() => returnService.createSalesReturn({
      invoiceId: invoice.id,
      items: [{ invoiceItemId: item.invoiceItemId, qty: 3 }],
    })).toThrow(/remain returnable/i);

    expect(stock()).toBe(8);
    expect(returnService.listSalesReturns({ invoiceId: invoice.id }).total).toBe(0);
  });

  it('rejects duplicate lines that together exceed the sold quantity', () => {
    const invoice = createInvoice();
    const item = invoice.items[0];

    expect(() => returnService.createSalesReturn({
      invoiceId: invoice.id,
      items: [
        { invoiceItemId: item.invoiceItemId, qty: 1 },
        { invoiceItemId: item.invoiceItemId, qty: 2 },
      ],
    })).toThrow(/remain returnable/i);

    expect(stock()).toBe(8);
  });

  it('tracks already returned quantities and blocks a second full return', () => {
    const invoice = createInvoice();
    const item = invoice.items[0];

    returnService.createSalesReturn({
      invoiceId: invoice.id,
      items: [{ invoiceItemId: item.invoiceItemId, qty: 2 }],
    });

    const context = returnService.getInvoiceReturnContext(invoice.id);
    expect(context.items[0].returnedQuantity).toBe(2);
    expect(context.items[0].returnableQuantity).toBe(0);
    expect(context.returns).toHaveLength(1);

    expect(() => returnService.createSalesReturn({
      invoiceId: invoice.id,
      items: [{ invoiceItemId: item.invoiceItemId, qty: 1 }],
    })).toThrow(/remain returnable/i);

    expect(stock()).toBe(10);
  });

  it('returns loose units using the pack conversion', () => {
    const invoice = invoiceService.createSaleInvoice({
      invoiceNumber: 'RET-LOOSE',
      customer: { name: 'Loose Return Customer' },
      items: [{
        inventoryItemId: looseItemId,
        qty: 5,
        saleUnit: 'TABLET',
        unitsPerPack: 10,
        price: 20,
        discount: 0,
        gstPercentage: 0,
      }],
      status: 'completed',
    }).invoice;

    expect(stock(looseItemId)).toBe(9.5);

    const salesReturn = returnService.createSalesReturn({
      invoiceId: invoice.id,
      refundMethod: 'cash',
      items: [{
        invoiceItemId: invoice.items[0].invoiceItemId,
        qty: 2,
        restock: true,
      }],
    });

    expect(salesReturn.items[0].saleQuantity).toBe(2);
    expect(salesReturn.items[0].quantity).toBe(0.2);
    expect(salesReturn.total).toBe(4);
    expect(stock(looseItemId)).toBe(9.7);
  });

  it('locks a returned invoice against edits and deletion', () => {
    const invoice = createInvoice();
    const item = invoice.items[0];

    returnService.createSalesReturn({
      invoiceId: invoice.id,
      items: [{ invoiceItemId: item.invoiceItemId, qty: 1 }],
    });

    expect(() => invoiceService.updateSaleInvoice(invoice.id, {
      customer: { name: 'Return Test Customer' },
      status: 'completed',
      items: [{
        inventoryItemId,
        qty: 1,
        saleUnit: 'PACK',
        unitsPerPack: 1,
        price: 20,
        discount: 10,
        gstPercentage: 12,
      }],
    })).toThrow(/sales return/i);

    expect(() => invoiceService.deleteSaleInvoice(invoice.id)).toThrow(/sales return/i);
  });

  it('voids a return, reverses restocked quantity and unlocks the invoice', () => {
    const invoice = createInvoice();
    const item = invoice.items[0];

    const salesReturn = returnService.createSalesReturn({
      invoiceId: invoice.id,
      items: [{ invoiceItemId: item.invoiceItemId, qty: 1, restock: true }],
    });

    expect(stock()).toBe(9);

    const result = returnService.voidSalesReturn(salesReturn.id);
    expect(result.voided).toBe(true);
    expect(stock()).toBe(8);
    expect(returnService.listSalesReturns({ invoiceId: invoice.id }).total).toBe(0);

    expect(() => invoiceService.updateSaleInvoice(invoice.id, {
      customer: { name: 'Return Test Customer' },
      status: 'completed',
      items: [{
        inventoryItemId,
        qty: 2,
        saleUnit: 'PACK',
        unitsPerPack: 1,
        price: 20,
        discount: 10,
        gstPercentage: 12,
      }],
    })).not.toThrow();
  });

  it('lists returns with a summary and filters by invoice and date', () => {
    const first = createInvoice({ invoiceNumber: 'RET-LIST-1' });
    const second = createInvoice({ invoiceNumber: 'RET-LIST-2' });

    returnService.createSalesReturn({
      invoiceId: first.id,
      date: '2025-08-01T10:00:00.000Z',
      refundMethod: 'cash',
      items: [{ invoiceItemId: first.items[0].invoiceItemId, qty: 1 }],
    });
    returnService.createSalesReturn({
      invoiceId: second.id,
      date: '2025-08-02T10:00:00.000Z',
      refundMethod: 'card',
      items: [{ invoiceItemId: second.items[0].invoiceItemId, qty: 2 }],
    });

    const all = returnService.listSalesReturns({ from: '2025-08-01', to: '2025-08-31' });
    expect(all.total).toBe(2);
    expect(all.summary.count).toBe(2);
    expect(all.summary.amount).toBe(60.48);

    const filtered = returnService.listSalesReturns({ invoiceId: second.id });
    expect(filtered.total).toBe(1);
    expect(filtered.returns[0].invoiceNumber).toBe('RET-LIST-2');
    expect(filtered.returns[0].refundMethod).toBe('card');
  });
});
