import {
  createSalesReturn,
  getInvoiceReturnContext,
  getSalesReturn,
  listSalesReturns,
  voidSalesReturn,
} from '../services/salesReturnService.js';

function sendError(res, error, fallback) {
  const status = error.statusCode || 500;
  res.status(status).json({
    success: false,
    message: error.message || fallback,
  });
}

export function createReturn(req, res) {
  try {
    const salesReturn = createSalesReturn(req.body);
    res.status(201).json({
      success: true,
      message: 'Sales return saved',
      return: salesReturn,
    });
  } catch (error) {
    console.error('Error saving sales return:', error);
    sendError(res, error, 'Failed to save the sales return');
  }
}

export function getReturnContext(req, res) {
  try {
    res.json(getInvoiceReturnContext(req.params.invoiceId));
  } catch (error) {
    console.error('Error loading invoice return context:', error);
    sendError(res, error, 'Failed to load the invoice return details');
  }
}

export function getReturn(req, res) {
  try {
    const salesReturn = getSalesReturn(req.params.id);
    if (!salesReturn) {
      return res.status(404).json({ success: false, message: 'Sales return not found' });
    }
    res.json(salesReturn);
  } catch (error) {
    console.error('Error fetching sales return:', error);
    sendError(res, error, 'Failed to fetch the sales return');
  }
}

export function listReturns(req, res) {
  try {
    res.json(listSalesReturns({
      invoiceId: req.query.invoiceId || '',
      from: req.query.from || '',
      to: req.query.to || '',
      q: req.query.q || '',
      limit: req.query.limit || 50,
      offset: req.query.offset || 0,
    }));
  } catch (error) {
    console.error('Error listing sales returns:', error);
    sendError(res, error, 'Failed to fetch sales returns');
  }
}

export function voidReturn(req, res) {
  try {
    const result = voidSalesReturn(req.params.id);
    res.json({
      success: true,
      message: 'Sales return voided and restocked quantities reversed',
      ...result,
    });
  } catch (error) {
    console.error('Error voiding sales return:', error);
    sendError(res, error, 'Failed to void the sales return');
  }
}
