import express from 'express';
import {
  getInvoice,
  getInvoicesByDateAndCustomer,
  saveInvoice,
  deleteInvoice,
  updateInvoice,
  voidInvoice
} from '../controllers/invoiceController.js';
import { cacheJson } from '../utils/responseCache.js';

const router = express.Router();

// Finalize a sale, snapshot its lines and deduct stock
router.post('/invoices', saveInvoice);

// Search/list sale invoices
router.get('/invoices', cacheJson('invoices', 30_000), getInvoicesByDateAndCustomer);

// Fetch one invoice with its full snapshot
router.get('/invoices/:id', getInvoice);

// Edit a sale and reconcile stock against the new lines
router.put('/invoices/:id', updateInvoice);

// Delete a sale and restore its stock
router.delete('/invoices/:id', deleteInvoice);

// Void a sale and restore its stock
router.post('/invoices/:id/void', voidInvoice);

export default router;
