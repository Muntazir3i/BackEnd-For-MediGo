/**
 * Small in-process response cache for expensive read-only endpoints.
 *
 * The shop runs one backend process, so a Map is enough. Writes call
 * invalidateCache() with the affected prefix; cached entries also expire on
 * their own so a missed invalidation cannot keep stale numbers forever.
 */
const store = new Map();

export function getCached(key) {
  const entry = store.get(key);
  if (!entry) return null;

  if (entry.expiresAt <= Date.now()) {
    store.delete(key);
    return null;
  }

  return entry.value;
}

export function setCached(key, value, ttlMs) {
  store.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

export function invalidateCache(prefix = '') {
  if (!prefix) {
    store.clear();
    return;
  }

  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

/**
 * Express middleware that caches successful JSON responses by URL.
 *
 * Error responses are never cached.
 */
export function cacheJson(prefix, ttlMs) {
  return (req, res, next) => {
    const key = `${prefix}:${req.originalUrl}`;
    const cached = getCached(key);

    if (cached !== null) {
      res.setHeader('X-Cache', 'HIT');
      return res.json(cached);
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        setCached(key, body, ttlMs);
      }
      res.setHeader('X-Cache', 'MISS');
      return originalJson(body);
    };

    return next();
  };
}
