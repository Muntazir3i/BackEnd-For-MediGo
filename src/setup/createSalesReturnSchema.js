/**
 * Sales returns / customer credit notes.
 *
 * A return is linked to the original invoice and keeps its own line snapshots.
 * Returning a line can either put the stock back on the shelf or mark it as
 * damaged and leave stock unchanged.
 */
import db from '../db/billPayment.js';

db.exec(`
CREATE TABLE IF NOT EXISTS sales_returns (
  id INTEGER PRIMARY KEY,
  returnNumber TEXT NOT NULL UNIQUE,
  invoiceId INTEGER NOT NULL REFERENCES invoices(id),
  invoiceNumber TEXT NOT NULL,
  date TEXT NOT NULL,
  customerName TEXT,
  customerPhone TEXT,
  reason TEXT,
  refundMethod TEXT NOT NULL DEFAULT 'cash',
  refundReference TEXT,
  subtotal REAL NOT NULL DEFAULT 0,
  totalDiscount REAL NOT NULL DEFAULT 0,
  totalGst REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  refundAmount REAL NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_return_items (
  id INTEGER PRIMARY KEY,
  returnId INTEGER NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
  invoiceItemId INTEGER REFERENCES invoice_items(id),
  inventoryItemId INTEGER REFERENCES inventory_items(id),
  productId INTEGER REFERENCES products(id),
  nameSnapshot TEXT NOT NULL,
  batchNumberSnapshot TEXT,
  expiryDateSnapshot TEXT,
  saleQuantity REAL NOT NULL,
  saleUnit TEXT,
  unitsPerPack REAL NOT NULL DEFAULT 1,
  quantity REAL NOT NULL,
  unitPrice REAL NOT NULL DEFAULT 0,
  mrpSnapshot REAL,
  discountPercent REAL NOT NULL DEFAULT 0,
  discountAmount REAL NOT NULL DEFAULT 0,
  gstPercent REAL NOT NULL DEFAULT 0,
  gstAmount REAL NOT NULL DEFAULT 0,
  lineSubtotal REAL NOT NULL,
  lineTotal REAL NOT NULL,
  restock INTEGER NOT NULL DEFAULT 1,
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sales_returns_invoice ON sales_returns(invoiceId);
CREATE INDEX IF NOT EXISTS idx_sales_returns_date ON sales_returns(date);
CREATE INDEX IF NOT EXISTS idx_sales_return_items_return ON sales_return_items(returnId);
CREATE INDEX IF NOT EXISTS idx_sales_return_items_invoice_item ON sales_return_items(invoiceItemId);
`);
