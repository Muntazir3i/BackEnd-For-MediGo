import express from 'express';
import fs from 'fs';
import path from 'path';
import db from '../db/billPayment.js';
import {
  backupDirectory,
  getPendingRestore,
  listBackups,
} from '../services/backupService.js';

const router = express.Router();
const databasePath = path.resolve(process.env.DB_PATH || 'billsNpayment.db');

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function dbSize() {
  return {
    databaseBytes: fileSize(databasePath),
    walBytes: fileSize(`${databasePath}-wal`),
    shmBytes: fileSize(`${databasePath}-shm`),
  };
}

router.get('/', (req, res) => {
  const startedAt = process.hrtime.bigint();

  try {
    db.prepare('SELECT 1 AS ok').get();
    const queryLatencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const backups = listBackups();
    const memory = process.memoryUsage();

    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      requestId: req.id || null,
      database: {
        connected: true,
        path: databasePath,
        queryLatencyMs: Number(queryLatencyMs.toFixed(2)),
        ...dbSize(),
      },
      backups: {
        directory: backupDirectory,
        count: backups.length,
        lastBackup: backups[0] || null,
        pendingRestore: getPendingRestore(),
      },
      process: {
        pid: process.pid,
        node: process.version,
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
      },
    });
  } catch (error) {
    res.status(503).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      requestId: req.id || null,
      database: {
        connected: false,
        path: databasePath,
        error: error.message,
        ...dbSize(),
      },
    });
  }
});

export default router;
