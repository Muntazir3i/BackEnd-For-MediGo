import { beforeEach, describe, expect, it } from 'vitest';
import {
  getCached,
  invalidateCache,
  setCached,
} from '../src/utils/responseCache.js';

describe('response cache', () => {
  beforeEach(() => invalidateCache());

  it('stores and reads a cached value', () => {
    setCached('invoices:test', { total: 1 }, 10_000);
    expect(getCached('invoices:test')).toEqual({ total: 1 });
  });

  it('expires entries after the TTL', async () => {
    setCached('insights:test', { total: 1 }, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(getCached('insights:test')).toBeNull();
  });

  it('invalidates only matching prefixes', () => {
    setCached('invoices:one', 1, 10_000);
    setCached('invoices:two', 2, 10_000);
    setCached('insights:one', 3, 10_000);

    invalidateCache('invoices');

    expect(getCached('invoices:one')).toBeNull();
    expect(getCached('invoices:two')).toBeNull();
    expect(getCached('insights:one')).toBe(3);
  });
});
