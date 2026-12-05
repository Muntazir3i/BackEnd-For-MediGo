/**
 * Sales returns / customer credit notes.
 *
 * Returning stock is transactional: the return header, line snapshots and the
 * optional stock movement either all commit or all roll back. A line can be
 * restocked (default) or recorded as damaged without changing stock.
 */
import db from '../db/billPayment.js';
import { applyStockMovement, cleanDisplay, round2, toNumber } from './inventoryService.js';
import { conflictError, notFoundError, validationError } from '../utils/httpError.js';
import { invalidateCache } from '../utils/responseCache.js';

const PACK_SALE_PATTERN = /^(PACK|PACKS|STRIP|STRIPS|BOX|BOXES|BOTTLE|BOTTLES|PIECE|PIECES|UNIT|UNITS)$/;
const VALID_REFUND_METHODS = new Set(['cash', 'upi', 'card', 'credit', 'none']);
const round4 = (value) => Math.round((Number(value) + Number.EPSILON) * 10000) / 10000;

const statements = {
  invoiceById: db.prepare('SELECT * FROM invoices WHERE id = ?'),
  invoiceItems: db.prepare('SELECT * FROM invoice_items WHERE invoiceId = ? ORDER BY id ASC'),
  returnedQuantities: db.prepare(`
    SELECT sri.invoiceItemId, COALESCE(SUM(sri.saleQuantity), 0) AS returnedQuantity
    FROM sales_return_items sri
    JOIN sales_returns sr ON sr.id = sri.returnId
    WHERE sr.invoiceId = ?
    GROUP BY sri.invoiceItemId
  `),
  returnByNumber: db.prepare('SELECT id FROM sales_returns WHERE returnNumber = ?'),
  insertReturn: db.prepare(`
    INSERT INTO sales_returns (
      returnNumber, invoiceId, invoiceNumber, date, customerName, customerPhone,
      reason, refundMethod, refundReference, subtotal, totalDiscount, totalGst,
      total, refundAmount, createdAt
    ) VALUES (
      @returnNumber, @invoiceId, @invoiceNumber, @date, @customerName, @customerPhone,
      @reason, @refundMethod, @refundReference, @subtotal, @totalDiscount, @totalGst,
      @total, @refundAmount, @createdAt
    )
  `),
  insertReturnItem: db.prepare(`
    INSERT INTO sales_return_items (
      returnId, invoiceItemId, inventoryItemId, productId, nameSnapshot,
      batchNumberSnapshot, expiryDateSnapshot, saleQuantity, saleUnit,
      unitsPerPack, quantity, unitPrice, mrpSnapshot, discountPercent,
      discountAmount, gstPercent, gstAmount, lineSubtotal, lineTotal,
      restock, createdAt
    ) VALUES (
      @returnId, @invoiceItemId, @inventoryItemId, @productId, @nameSnapshot,
      @batchNumberSnapshot, @expiryDateSnapshot, @saleQuantity, @saleUnit,
      @unitsPerPack, @quantity, @unitPrice, @mrpSnapshot, @discountPercent,
      @discountAmount, @gstPercent, @gstAmount, @lineSubtotal, @lineTotal,
      @restock, @createdAt
    )
  `),
  returnById: db.prepare('SELECT * FROM sales_returns WHERE id = ?'),
  itemsByReturn: db.prepare('SELECT * FROM sales_return_items WHERE returnId = ? ORDER BY id ASC'),
  deleteReturnItems: db.prepare('DELETE FROM sales_return_items WHERE returnId = ?'),
  deleteReturn: db.prepare('DELETE FROM sales_returns WHERE id = ?'),
  returnsForInvoice: db.prepare(`
    SELECT * FROM sales_returns WHERE invoiceId = ? ORDER BY date DESC, id DESC
  `),
  listReturns: db.prepare(`
    SELECT * FROM sales_returns
    WHERE (@invoiceId IS NULL OR invoiceId = @invoiceId)
      AND (@from IS NULL OR date >= @from)
      AND (@to IS NULL OR date < date(@to, '+1 day'))
      AND (
        @q IS NULL
        OR returnNumber LIKE @q
        OR invoiceNumber LIKE @q
        OR customerName LIKE @q
        OR customerPhone LIKE @q
      )
    ORDER BY date DESC, id DESC
    LIMIT @limit OFFSET @offset
  `),
  countReturns: db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(SUM(refundAmount), 0) AS amount
    FROM sales_returns
    WHERE (@invoiceId IS NULL OR invoiceId = @invoiceId)
      AND (@from IS NULL OR date >= @from)
      AND (@to IS NULL OR date < date(@to, '+1 day'))
      AND (
        @q IS NULL
        OR returnNumber LIKE @q
        OR invoiceNumber LIKE @q
        OR customerName LIKE @q
        OR customerPhone LIKE @q
      )
  `)
};

function normalizeDateTime(value) {
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function createReturnNumber() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = `RET-${Math.floor(100000 + Math.random() * 900000)}`;
    if (!statements.returnByNumber.get(candidate)) return candidate;
  }

  throw conflictError('Could not generate a unique return number. Please retry.');
}

function normalizeRefundMethod(value) {
  const method = String(value || 'cash').trim().toLowerCase();
  return VALID_REFUND_METHODS.has(method) ? method : 'cash';
}

function mapReturn(header, items = []) {
  return {
    id: header.id,
    returnNumber: header.returnNumber,
    invoiceId: header.invoiceId,
    invoiceNumber: header.invoiceNumber,
    date: header.date,
    customer: {
      name: header.customerName || '',
      phone: header.customerPhone || ''
    },
    customerName: header.customerName || '',
    customerPhone: header.customerPhone || '',
    reason: header.reason || '',
    refundMethod: header.refundMethod || 'cash',
    refundReference: header.refundReference || '',
    subtotal: header.subtotal,
    totalDiscount: header.totalDiscount,
    totalGst: header.totalGst,
    total: header.total,
    refundAmount: header.refundAmount,
    createdAt: header.createdAt,
    items: items.map((item) => ({
      id: item.id,
      returnId: item.returnId,
      invoiceItemId: item.invoiceItemId,
      inventoryItemId: item.inventoryItemId,
      productId: item.productId,
      name: item.nameSnapshot,
      batchNumber: item.batchNumberSnapshot || '',
      expiryDate: item.expiryDateSnapshot || '',
      saleQuantity: item.saleQuantity,
      saleUnit: item.saleUnit || 'PACK',
      unitsPerPack: item.unitsPerPack,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      mrp: item.mrpSnapshot,
      discount: item.discountPercent,
      gstPercentage: item.gstPercent,
      lineSubtotal: item.lineSubtotal,
      lineTotal: item.lineTotal,
      restock: Number(item.restock) === 1
    }))
  };
}

function loadReturnById(id) {
  const header = statements.returnById.get(Number(id));
  if (!header) return null;
  return mapReturn(header, statements.itemsByReturn.all(header.id));
}

/**
 * Full invoice + already-returned quantities for the return dialog.
 */
export function getInvoiceReturnContext(invoiceId) {
  const id = Number(invoiceId);
  if (!Number.isSafeInteger(id) || id <= 0) throw validationError('Invalid invoice id');

  const invoice = statements.invoiceById.get(id);
  if (!invoice) throw notFoundError('Invoice not found');

  const returnedByItem = new Map(
    statements.returnedQuantities.all(id).map((row) => [
      row.invoiceItemId,
      Number(row.returnedQuantity) || 0
    ])
  );

  const items = statements.invoiceItems.all(id).map((item) => {
    const returned = returnedByItem.get(item.id) || 0;
    const saleQuantity = Number(item.saleQuantity) || 0;

    return {
      invoiceItemId: item.id,
      inventoryItemId: item.inventoryItemId,
      productId: item.productId,
      name: item.nameSnapshot,
      batchNumber: item.batchNumberSnapshot || '',
      expiryDate: item.expiryDateSnapshot || '',
      saleQuantity,
      saleUnit: item.saleUnit || 'PACK',
      unitsPerPack: Number(item.unitsPerPack) || 1,
      unitPrice: Number(item.unitPrice) || 0,
      mrp: Number(item.mrpSnapshot) || 0,
      discount: Number(item.discountPercent) || 0,
      gstPercentage: Number(item.gstPercent) || 0,
      lineSubtotal: Number(item.lineSubtotal) || 0,
      lineTotal: Number(item.lineTotal) || 0,
      returnedQuantity: returned,
      returnableQuantity: Math.max(0, round2(saleQuantity - returned))
    };
  });

  return {
    invoice: {
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      date: invoice.createdAt,
      customerName: invoice.customerName,
      customerPhone: invoice.customerPhone || '',
      status: invoice.status,
      stockDeducted: invoice.stockDeducted,
      legacyRecord: invoice.legacyRecord,
      total: invoice.total
    },
    items,
    returns: statements.returnsForInvoice.all(id).map((header) => mapReturn(header)),
    canReturn:
      invoice.status !== 'voided'
      && Number(invoice.stockDeducted) === 1
      && Number(invoice.legacyRecord) !== 1
  };
}

/**
 * Create a return for one or more invoice lines.
 *
 * `items[].qty` is in the invoice's sale unit (same number the cashier sees on
 * the bill). Stock is added back in packs, matching invoice_items.quantity.
 */
export function createSalesReturn(payload = {}) {
  const invoiceId = Number(payload.invoiceId ?? payload.invoice?.id);
  if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
    throw validationError('Invalid invoice id');
  }

  const invoice = statements.invoiceById.get(invoiceId);
  if (!invoice) throw notFoundError('Invoice not found');
  if (invoice.status === 'voided') {
    throw conflictError('This invoice has been voided and cannot be returned.');
  }
  if (Number(invoice.stockDeducted) !== 1 || Number(invoice.legacyRecord) === 1) {
    throw conflictError('This legacy invoice cannot be returned because it never deducted stock.');
  }

  const requestedItems = Array.isArray(payload.items)
    ? payload.items
    : Array.isArray(payload.lines)
      ? payload.lines
      : [];
  if (requestedItems.length === 0) {
    throw validationError('Select at least one medicine to return');
  }

  const invoiceItems = statements.invoiceItems.all(invoiceId);
  const invoiceItemsById = new Map(invoiceItems.map((item) => [Number(item.id), item]));
  const returnedByItem = new Map(
    statements.returnedQuantities.all(invoiceId).map((row) => [
      row.invoiceItemId,
      Number(row.returnedQuantity) || 0
    ])
  );
  const requestedByItem = new Map();

  const lines = requestedItems.map((request) => {
    const invoiceItemId = Number(request.invoiceItemId ?? request.id);
    const invoiceItem = invoiceItemsById.get(invoiceItemId);

    if (!invoiceItem) {
      throw validationError('One of the selected lines does not belong to this invoice');
    }

    const qty = toNumber(request.qty ?? request.saleQuantity ?? request.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw validationError(`Enter a return quantity for ${invoiceItem.nameSnapshot}`);
    }

    const alreadyReturned =
      (returnedByItem.get(invoiceItemId) || 0)
      + (requestedByItem.get(invoiceItemId) || 0);
    const soldQuantity = Number(invoiceItem.saleQuantity) || 0;
    const remaining = round2(soldQuantity - alreadyReturned);

    if (qty > remaining + 1e-9) {
      throw conflictError(
        `Only ${remaining} ${invoiceItem.saleUnit || 'unit'}(s) of ${invoiceItem.nameSnapshot} remain returnable.`
      );
    }

    requestedByItem.set(invoiceItemId, (requestedByItem.get(invoiceItemId) || 0) + qty);

    const unitsPerPack = Math.max(1, Number(invoiceItem.unitsPerPack) || 1);
    const saleUnit = String(invoiceItem.saleUnit || 'PACK').toUpperCase();
    const isPackSale = PACK_SALE_PATTERN.test(saleUnit);
    const packQuantity = round4(isPackSale ? qty : qty / unitsPerPack);
    const unitPrice = Number(invoiceItem.unitPrice) || 0;
    const lineSubtotal = round2(unitPrice * packQuantity);
    const discountPercent = Number(invoiceItem.discountPercent) || 0;
    const discountAmount = round2(lineSubtotal * (discountPercent / 100));
    const gstPercent = Number(invoiceItem.gstPercent) || 0;
    const gstAmount = round2((lineSubtotal - discountAmount) * (gstPercent / 100));
    const lineTotal = round2(lineSubtotal - discountAmount + gstAmount);
    const restock = !(
      request.restock === false
      || request.restock === 0
      || request.restock === '0'
      || request.restock === 'false'
    );

    return {
      invoiceItem,
      qty: round2(qty),
      unitsPerPack,
      saleUnit,
      quantity: packQuantity,
      unitPrice,
      discountPercent,
      discountAmount,
      gstPercent,
      gstAmount,
      lineSubtotal,
      lineTotal,
      restock
    };
  });

  const subtotal = round2(lines.reduce((sum, line) => sum + line.lineSubtotal, 0));
  const totalDiscount = round2(lines.reduce((sum, line) => sum + line.discountAmount, 0));
  const totalGst = round2(lines.reduce((sum, line) => sum + line.gstAmount, 0));
  const total = round2(subtotal - totalDiscount + totalGst);
  const createdAt = normalizeDateTime(payload.date ?? payload.createdAt);
  const refundMethod = normalizeRefundMethod(payload.refundMethod);
  const reason = cleanDisplay(payload.reason).slice(0, 500);
  const refundReference = cleanDisplay(payload.refundReference).slice(0, 120);

  const transaction = db.transaction(() => {
    const returnNumber = createReturnNumber();
    const result = statements.insertReturn.run({
      returnNumber,
      invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      date: createdAt,
      customerName: cleanDisplay(payload.customerName ?? invoice.customerName) || null,
      customerPhone: cleanDisplay(payload.customerPhone ?? invoice.customerPhone) || null,
      reason: reason || null,
      refundMethod,
      refundReference: refundReference || null,
      subtotal,
      totalDiscount,
      totalGst,
      total,
      refundAmount: total,
      createdAt
    });

    const returnId = Number(result.lastInsertRowid);

    for (const line of lines) {
      const item = line.invoiceItem;

      statements.insertReturnItem.run({
        returnId,
        invoiceItemId: item.id,
        inventoryItemId: item.inventoryItemId,
        productId: item.productId,
        nameSnapshot: item.nameSnapshot,
        batchNumberSnapshot: item.batchNumberSnapshot || null,
        expiryDateSnapshot: item.expiryDateSnapshot || null,
        saleQuantity: line.qty,
        saleUnit: line.saleUnit,
        unitsPerPack: line.unitsPerPack,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        mrpSnapshot: item.mrpSnapshot,
        discountPercent: line.discountPercent,
        discountAmount: line.discountAmount,
        gstPercent: line.gstPercent,
        gstAmount: line.gstAmount,
        lineSubtotal: line.lineSubtotal,
        lineTotal: line.lineTotal,
        restock: line.restock ? 1 : 0,
        createdAt
      });

      if (line.restock && item.inventoryItemId) {
        applyStockMovement({
          inventoryItemId: item.inventoryItemId,
          delta: line.quantity,
          type: 'sale_return',
          referenceType: 'sales_return',
          referenceId: returnId,
          note: `Return ${returnNumber} for invoice ${invoice.invoiceNumber}`
        });
      }
    }

    return loadReturnById(returnId);
  });

  const result = transaction.immediate();
  invalidateCache('invoices');
  invalidateCache('insights');
  invalidateCache('returns');
  return result;
}

export function getSalesReturn(id) {
  return loadReturnById(id);
}

/**
 * Void a return and reverse only the quantities that were restocked.
 *
 * The reversal fails if those units have already been sold again, so stock can
 * never go negative.
 */
export function voidSalesReturn(id) {
  const returnId = Number(id);
  if (!Number.isSafeInteger(returnId) || returnId <= 0) {
    throw validationError('Invalid sales return id');
  }

  const transaction = db.transaction(() => {
    const header = statements.returnById.get(returnId);
    if (!header) throw notFoundError('Sales return not found');

    const items = statements.itemsByReturn.all(returnId);

    for (const item of items) {
      if (Number(item.restock) !== 1 || !item.inventoryItemId) continue;

      applyStockMovement({
        inventoryItemId: item.inventoryItemId,
        delta: -Number(item.quantity),
        type: 'sale_return_void',
        referenceType: 'sales_return',
        referenceId: returnId,
        note: `Return ${header.returnNumber} voided`
      });
    }

    statements.deleteReturnItems.run(returnId);
    statements.deleteReturn.run(returnId);

    return { voided: true, return: mapReturn(header, items) };
  });

  const result = transaction.immediate();
  invalidateCache('invoices');
  invalidateCache('insights');
  invalidateCache('returns');
  return result;
}

export function listSalesReturns({
  invoiceId = '',
  from = '',
  to = '',
  q = '',
  limit = 50,
  offset = 0
} = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const params = {
    invoiceId: Number(invoiceId) > 0 ? Number(invoiceId) : null,
    from: from && String(from).trim() !== '' ? String(from).trim() : null,
    to: to && String(to).trim() !== '' ? String(to).trim() : null,
    q: q && String(q).trim() !== '' ? `%${String(q).trim()}%` : null
  };

  const summary = statements.countReturns.get(params);
  const rows = statements.listReturns.all({
    ...params,
    limit: safeLimit,
    offset: safeOffset
  });

  return {
    returns: rows.map((header) => mapReturn(header)),
    total: Number(summary.total) || 0,
    summary: {
      count: Number(summary.total) || 0,
      amount: round2(summary.amount)
    },
    limit: safeLimit,
    offset: safeOffset,
    hasMore: safeOffset + rows.length < (Number(summary.total) || 0)
  };
}
