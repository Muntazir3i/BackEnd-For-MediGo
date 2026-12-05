import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';

const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 500;
const STATIC_ASSET_PATTERN = /\.(?:js|css|map|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)$/i;

/**
 * Attach a request id and log one structured line per request.
 *
 * Static assets are skipped so the log stays focused on API and page traffic.
 */
export function requestLogger(req, res, next) {
  if (req.path.startsWith('/assets/') || STATIC_ASSET_PATTERN.test(req.path)) {
    return next();
  }

  const requestId = req.get('X-Request-Id') || randomUUID();
  const startedAt = process.hrtime.bigint();

  req.id = requestId;
  res.setHeader('X-Request-Id', requestId);

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const fields = {
      requestId,
      method: req.method,
      path: req.path,
      queryKeys: Object.keys(req.query || {}),
      status: res.statusCode,
      durationMs: Number(durationMs.toFixed(1)),
    };

    if (res.statusCode >= 500) {
      logger.error('request failed', fields);
    } else if (res.statusCode >= 400) {
      logger.warn('request rejected', fields);
    } else if (durationMs >= SLOW_REQUEST_MS) {
      logger.warn('slow request', fields);
    } else {
      logger.info('request', fields);
    }
  });

  return next();
}

export default requestLogger;
