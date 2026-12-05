import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let db;
let service;
let firstItemId;
let secondItemId;
let tempDir;

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function insertProductWithBatch(name, batchNumber) {
  const normalized = `${name} ${batchNumber}`.toLowerCase();
  const product = db.prepare(`
    INSERT INTO products (
      name, normalizedName, category, manufacturer,
      defaultPurchasePrice, defaultMrp, defaultSellingPrice,
      discount, gstPercentage, drugSchedule, isActive
    ) VALUES (?, ?, 'Tablet', 'Test Pharma', 10, 20, 20, 0, 12, NULL, 1)
  `).run(name, normalized);

  const inventory = db.prepare(`
    INSERT INTO inventory_items (
      productId, batchNumber, batchKey, expiryDate, quantity,
      purchasePrice, mrp, sellingPrice, discount, gstPercentage,
      unitsPerPack, unitLabel, isActive
    ) VALUES (?, ?, ?, '2028-12-31', 10, 10, 20, 20, 0, 12, 1, 'PACK', 1)
  `).run(product.lastInsertRowid, batchNumber, batchNumber.toLowerCase());

  return Number(inventory.lastInsertRowid);
}

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'medigo-invoice-test-'));
  process.env.DB_PATH = path.join(tempDir, 'test.db');
  vi.resetModules();

  db = (await import('../src/db/billPayment.js')).default;
  await import('../src/setup/createInventorySchema.js');
  await import('../src/setup/createSettingsSchema.js');
  await import('../src/setup/createSalesReturnSchema.js');

  firstItemId = insertProductWithBatch('Paracetamol 500mg', 'BATCH-A');
  secondItemId = insertProductWithBatch('Cetirizine 10mg', 'BATCH-B');

  service = await import('../src/services/salesInvoiceService.js');
});

beforeEach(() => {
  db.exec(`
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

function invoicePayload(overrides = {}) {
  return {
    invoiceNumber: `TEST-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    customer: { name: 'Test Customer', phone: '9999999999' },
    items: [{
      inventoryItemId: firstItemId,
      qty: 2,
      saleUnit: 'PACK',
      unitsPerPack: 1,
      price: 20,
      discount: 10,
      gstPercentage: 12,
    }],
    status: 'completed',
    ...overrides,
  };
}

describe('sales invoice service', () => {
  it('calculates discount and GST totals and deducts stock', () => {
    const { invoice } = service.createSaleInvoice(invoicePayload());

    expect(invoice.subtotal).toBe(40);
    expect(invoice.totalDiscount).toBe(4);
    expect(invoice.totalGst).toBe(4.32);
    expect(invoice.total).toBe(40.32);
    expect(invoice.items).toHaveLength(1);
    expect(invoice.items[0].lineTotal).toBe(40.32);

    const stock = db.prepare('SELECT quantity FROM inventory_items WHERE id = ?').get(firstItemId);
    expect(stock.quantity).toBe(8);
  });

  it('stores a custom invoice date when creating a sale', () => {
    const { invoice } = service.createSaleInvoice(invoicePayload({
      date: '2025-04-09T10:20:30.000Z',
    }));

    expect(invoice.date).toBe('2025-04-09T10:20:30.000Z');
    expect(invoice.createdAt).toBe('2025-04-09T10:20:30.000Z');
  });

  it('changes the invoice date while preserving the time of day', () => {
    const { invoice } = service.createSaleInvoice(invoicePayload({
      date: '2025-04-09T10:20:30.000Z',
    }));

    const edited = service.updateSaleInvoice(invoice.id, {
      customer: { name: 'Test Customer' },
      status: 'completed',
      date: '2025-05-19T10:20:30.000Z',
      items: [{
        inventoryItemId: firstItemId,
        qty: 2,
        saleUnit: 'PACK',
        unitsPerPack: 1,
        price: 20,
        discount: 10,
        gstPercentage: 12,
      }],
    });

    expect(edited.date).toBe('2025-05-19T10:20:30.000Z');
    expect(edited.createdAt).toBe('2025-05-19T10:20:30.000Z');
  });

  it('reconciles stock and totals when an invoice line is edited', () => {
    const { invoice } = service.createSaleInvoice(invoicePayload());

    const edited = service.updateSaleInvoice(invoice.id, {
      customer: { name: 'Test Customer' },
      status: 'completed',
      items: [{
        inventoryItemId: firstItemId,
        qty: 1,
        saleUnit: 'PACK',
        unitsPerPack: 1,
        price: 20,
        discount: 10,
        gstPercentage: 12,
      }],
    });

    expect(edited.total).toBe(20.16);
    expect(edited.items).toHaveLength(1);
    expect(edited.items[0].lineTotal).toBe(20.16);

    const stock = db.prepare('SELECT quantity FROM inventory_items WHERE id = ?').get(firstItemId);
    expect(stock.quantity).toBe(9);
  });

  it('restores stock when a line is removed during an edit', () => {
    const { invoice } = service.createSaleInvoice(invoicePayload({
      items: [
        {
          inventoryItemId: firstItemId,
          qty: 2,
          saleUnit: 'PACK',
          unitsPerPack: 1,
          price: 20,
          discount: 0,
          gstPercentage: 12,
        },
        {
          inventoryItemId: secondItemId,
          qty: 3,
          saleUnit: 'PACK',
          unitsPerPack: 1,
          price: 15,
          discount: 0,
          gstPercentage: 12,
        },
      ],
    }));

    expect(editedStock(firstItemId)).toBe(8);
    expect(editedStock(secondItemId)).toBe(7);

    service.updateSaleInvoice(invoice.id, {
      customer: { name: 'Test Customer' },
      status: 'completed',
      items: [{
        inventoryItemId: firstItemId,
        qty: 2,
        saleUnit: 'PACK',
        unitsPerPack: 1,
        price: 20,
        discount: 0,
        gstPercentage: 12,
      }],
    });

    expect(editedStock(firstItemId)).toBe(8);
    expect(editedStock(secondItemId)).toBe(10);
  });

  it('rejects an edit that exceeds available stock', () => {
    const { invoice } = service.createSaleInvoice(invoicePayload());

    expect(() => service.updateSaleInvoice(invoice.id, {
      customer: { name: 'Test Customer' },
      status: 'completed',
      items: [{
        inventoryItemId: firstItemId,
        qty: 11,
        saleUnit: 'PACK',
        unitsPerPack: 1,
        price: 20,
        discount: 0,
        gstPercentage: 12,
      }],
    })).toThrow(/only has .* pack/i);

    expect(editedStock(firstItemId)).toBe(8);
  });

  it('returns a paginated search with a summary over the filtered set', () => {
    service.createSaleInvoice(invoicePayload({
      invoiceNumber: 'PAGE-1',
      date: '2025-05-01T09:00:00.000Z',
    }));
    service.createSaleInvoice(invoicePayload({
      invoiceNumber: 'PAGE-2',
      date: '2025-05-02T09:00:00.000Z',
      status: 'pending',
    }));

    const page = service.searchInvoicePage({
      from: '2025-05-01',
      to: '2025-05-31',
      limit: 1,
      offset: 0,
    });

    expect(page.total).toBe(2);
    expect(page.invoices).toHaveLength(1);
    expect(page.hasMore).toBe(true);
    expect(page.summary.count).toBe(2);
    expect(page.summary.total).toBe(80.64);
    expect(page.summary.pending).toBe(40.32);
    expect(page.summary.completed).toBe(40.32);
    expect(page.summary.average).toBe(round2(80.64 / 2));
    expect(page.invoices[0].itemCount).toBe(1);
  });

  it('filters invoice pages by status', () => {
    service.createSaleInvoice(invoicePayload({
      invoiceNumber: 'STATUS-1',
      date: '2025-06-01T09:00:00.000Z',
    }));
    service.createSaleInvoice(invoicePayload({
      invoiceNumber: 'STATUS-2',
      date: '2025-06-02T09:00:00.000Z',
      status: 'pending',
    }));

    const pending = service.searchInvoicePage({
      from: '2025-06-01',
      to: '2025-06-30',
      status: 'pending',
    });

    expect(pending.total).toBe(1);
    expect(pending.invoices[0].invoiceNumber).toBe('STATUS-2');
    expect(pending.summary.pending).toBe(40.32);
    expect(pending.summary.completed).toBe(0);
  });
});

function editedStock(inventoryItemId) {
  return db.prepare('SELECT quantity FROM inventory_items WHERE id = ?').get(inventoryItemId).quantity;
}
