/**
 * Disposable backend for Playwright smoke tests.
 *
 * Runs from a temporary working directory so the real bills, supplier and
 * backup files are never touched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medigo-e2e-'));

process.env.DB_PATH = path.join(dataDir, 'billsNpayment.db');
process.env.PORT = process.env.E2E_PORT || '8108';
process.env.DISABLE_BACKUP_SCHEDULER = '1';
process.env.DISABLE_HTTPS = '1';
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'e2e-not-used';

// Relative paths (supplier.db, backups, .env) now resolve inside the temp dir.
process.chdir(dataDir);

function cleanup() {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Best effort only.
  }
}

process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

await import('../src/setup/createInventorySchema.js');
await import('../src/setup/createSupplierTable.js');
await import('../src/setup/createBillsPaymnetTable.js');
await import('../src/setup/createExpirySchema.js');
await import('../src/setup/createCreditNoteSchema.js');
await import('../src/setup/createSalesReturnSchema.js');
await import('../src/setup/createLedgerSchema.js');
await import('../src/setup/createSettingsSchema.js');

const db = (await import('../src/db/billPayment.js')).default;

function addInventoryItem({ name, batchNumber, quantity, mrp, sellingPrice, gstPercentage = 12 }) {
  const product = db.prepare(`
    INSERT INTO products (
      name, normalizedName, category, manufacturer,
      defaultPurchasePrice, defaultMrp, defaultSellingPrice,
      discount, gstPercentage, drugSchedule, isActive
    ) VALUES (?, ?, 'Tablet', 'E2E Pharma', ?, ?, ?, 0, ?, NULL, 1)
  `).run(
    name,
    `${name} ${batchNumber}`.toLowerCase(),
    Math.max(1, sellingPrice - 5),
    mrp,
    sellingPrice,
    gstPercentage,
  );

  const inventory = db.prepare(`
    INSERT INTO inventory_items (
      productId, batchNumber, batchKey, expiryDate, quantity,
      purchasePrice, mrp, sellingPrice, discount, gstPercentage,
      unitsPerPack, unitLabel, supplier, billNumber, isActive
    ) VALUES (?, ?, ?, '2028-12-31', ?, ?, ?, ?, 0, ?, 1, 'PACK', 'E2E SUPPLIER', 'E2E-PUR-1', 1)
  `).run(
    product.lastInsertRowid,
    batchNumber,
    batchNumber.toLowerCase(),
    quantity,
    Math.max(1, sellingPrice - 5),
    mrp,
    sellingPrice,
    gstPercentage,
  );

  return {
    productId: Number(product.lastInsertRowid),
    inventoryItemId: Number(inventory.lastInsertRowid),
  };
}

const billingItem = addInventoryItem({
  name: 'E2E Billing Paracetamol',
  batchNumber: 'E2EBATCH-UI',
  quantity: 100,
  mrp: 25,
  sellingPrice: 22,
});

const editItem = addInventoryItem({
  name: 'E2E Edit Cetirizine',
  batchNumber: 'E2EBATCH-EDIT',
  quantity: 100,
  mrp: 18,
  sellingPrice: 15,
});

const searchItem = addInventoryItem({
  name: 'E2E Batch Search Medicine',
  batchNumber: 'E2EBATCH-PUR',
  quantity: 20,
  mrp: 30,
  sellingPrice: 28,
});

const bill = db.prepare(`
  INSERT INTO purchase_bills (
    invoice, date, supplierName, supplierDrugLn, supplierContact,
    totalAmount, totalGst, totalDiscount, total, type, status, createdAt, updatedAt
  ) VALUES (
    'E2E-PUR-1', '2026-11-01', 'E2E SUPPLIER', 'DL-E2E', '9000000000',
    100, 12, 0, 112, 'Bill', 'posted', datetime('now'), datetime('now')
  )
`).run();

db.prepare(`
  INSERT INTO purchase_items (
    purchaseBillId, productId, inventoryItemId, nameSnapshot,
    batchNumberSnapshot, expiryDateSnapshot, quantity, free,
    unitPrice, mrp, discount, gstPercentage, supplierSnapshot, categorySnapshot, createdAt
  ) VALUES (?, ?, ?, ?, ?, '2028-12-31', 5, 0, 20, 30, 0, 12, 'E2E SUPPLIER', 'Tablet', datetime('now'))
`).run(
  bill.lastInsertRowid,
  searchItem.productId,
  searchItem.inventoryItemId,
  'E2E Batch Search Medicine',
  'E2EBATCH-PUR',
);

const { createSaleInvoice } = await import('../src/services/salesInvoiceService.js');
createSaleInvoice({
  invoiceNumber: 'E2E-INV-EDIT',
  customer: { name: 'E2E Edit Customer', phone: '9000000001' },
  items: [{
    inventoryItemId: editItem.inventoryItemId,
    qty: 2,
    saleUnit: 'PACK',
    unitsPerPack: 1,
    price: 15,
    discount: 0,
    gstPercentage: 12,
  }],
  status: 'completed',
  date: new Date().toISOString(),
});

console.log(`E2E database ready at ${process.env.DB_PATH}`);
console.log(JSON.stringify({
  billingItemId: billingItem.inventoryItemId,
  editItemId: editItem.inventoryItemId,
  searchItemId: searchItem.inventoryItemId,
  batch: 'E2EBATCH-PUR',
  editInvoice: 'E2E-INV-EDIT',
}));

// Importing the app starts the HTTP listener and serves ../MediGo/dist.
await import('../src/index.js');
