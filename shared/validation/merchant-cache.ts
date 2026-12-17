/**
 * TTL-bounded in-memory cache for merchant reads.
 *
 * Both the settlement engine and the API gateway read the same merchant
 * record multiple times during a single request lifecycle (validation,
 * fee-rule parsing, daily-limit check).  Hitting Prisma on every read
 * adds unnecessary latency and DB load when the merchant record rarely
 * changes between requests.
 *
 * The cache is keyed by merchant ID and evicts entries after `ttlMs`
 * (default 30 s).  Writes (upsert / update / suspend) should call
 * `merchantCache.invalidate(id)` to avoid serving stale data.
 */

const DEFAULT_TTL_MS = 30_000;

export interface SharedRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: any[]): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class MerchantCache<T = Record<string, unknown>> {
  private store = new Map<string, CacheEntry<T>>();
  private ttlMs: number;
  private redis?: SharedRedisClient;

  constructor(ttlMs: number = DEFAULT_TTL_MS, redis?: SharedRedisClient) {
    this.ttlMs = ttlMs;
    this.redis = redis;
  }

  attachRedis(redis: SharedRedisClient): void {
    this.redis = redis;
  }

  getRedis(): SharedRedisClient | undefined {
    return this.redis;
  }

  get(id: string): T | undefined {
    const entry = this.store.get(id);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(id);
      return undefined;
    }
    return entry.value;
  }

  set(id: string, value: T): void {
    this.store.set(id, { value, expiresAt: Date.now() + this.ttlMs });
  }

  invalidate(id: string): void {
    this.store.delete(id);
  }

  async invalidateShared(id: string): Promise<void> {
    this.store.delete(id);
    if (this.redis) {
      await this.redis.del(`merchant:${id}`).catch(() => {});
    }
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }

  get ttlSeconds(): number {
    return Math.max(1, Math.ceil(this.ttlMs / 1000));
  }
}

/**
 * Read-through helper: when a shared Redis client is attached to `cache`
 * (or passed explicitly), checks `merchant:${id}` in Redis so cross-service
 * invalidations (`redis.del('merchant:' + id)` from api-gateway) take effect
 * immediately without waiting for local TTL expiry (#1233).
 */
export async function getCachedMerchant<T>(
  id: string,
  cache: MerchantCache<T>,
  loader: (id: string) => Promise<T | null>,
  redisOverride?: SharedRedisClient,
): Promise<T | null> {
  const sharedRedis = redisOverride ?? cache.getRedis();
  if (sharedRedis) {
    try {
      const raw = await sharedRedis.get(`merchant:${id}`);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as T;
        cache.set(id, parsed);
        return parsed;
      }
      // Key missing in Redis (either expired or explicitly invalidated by api-gateway):
      // evict any stale local in-memory entry and reload from source of truth.
      cache.invalidate(id);
    } catch {
      // Redis unavailable — fall back to local cache / loader
      const local = cache.get(id);
      if (local !== undefined) return local;
    }

    const fresh = await loader(id);
    if (fresh !== null) {
      cache.set(id, fresh);
      await sharedRedis
        .set(`merchant:${id}`, JSON.stringify(fresh), 'EX', cache.ttlSeconds)
        .catch(() => {});
    }
    return fresh;
  }

  const cached = cache.get(id);
  if (cached !== undefined) return cached;

  const fresh = await loader(id);
  if (fresh !== null) {
    cache.set(id, fresh);
  }
  return fresh;
}
