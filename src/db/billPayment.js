import Database from 'better-sqlite3';
import { logger } from '../utils/logger.js';

const databasePath = process.env.DB_PATH || 'billsNpayment.db';
const db = new Database(databasePath); // Will create if doesn't exist

// WAL keeps reads responsive while a sale/purchase transaction is writing.
// busy_timeout lets a second writer wait briefly instead of failing with
// SQLITE_BUSY when two tills submit at the same moment.
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

// Time every prepared statement and log the slow ones. The threshold is high
// enough that normal shop queries stay quiet.
const configuredSlowQueryMs = Number(process.env.SLOW_QUERY_MS);
const slowQueryMs = Number.isFinite(configuredSlowQueryMs) ? configuredSlowQueryMs : 100;
const originalPrepare = db.prepare.bind(db);

db.prepare = (sql) => {
  const statement = originalPrepare(sql);

  return new Proxy(statement, {
    get(target, prop) {
      const value = Reflect.get(target, prop);

      if (typeof value === 'function' && ['all', 'get', 'run'].includes(prop)) {
        return (...args) => {
          const startedAt = process.hrtime.bigint();

          try {
            return value.apply(target, args);
          } finally {
            const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
            if (durationMs >= slowQueryMs) {
              logger.warn('slow query', {
                durationMs: Number(durationMs.toFixed(1)),
                sql: String(sql).replace(/\s+/g, ' ').trim().slice(0, 240),
              });
            }
          }
        };
      }

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};

// Function to fetch all bills and payments
export function fetchAllData() {
    const billsQuery = db.prepare(`
        SELECT * FROM purchase_bills WHERE status <> 'void'
    `);
    const paymentsQuery = db.prepare('SELECT * FROM payments');

    const bills = billsQuery.all();
    const payments = paymentsQuery.all();

    return { bills, payments };
}

export function fetchDataBySupplier(supplierName) {
    const billsQuery = db.prepare(`
        SELECT * FROM purchase_bills WHERE supplierName = ? AND status <> 'void'
    `);
    const paymentsQuery = db.prepare('SELECT * FROM payments WHERE supplierName = ?');

    const bills = billsQuery.all(supplierName);
    const payments = paymentsQuery.all(supplierName);

    return { bills, payments };
}

export default db;
