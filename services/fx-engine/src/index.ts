/**
 * FX Engine — BettaPay Backend
 *
 * Provides exchange rate quotes for currency pairs.
 * Rates are fetched from an external API at a configurable interval and
 * cached in memory with a TTL. Hardcoded defaults serve as fallback.
 *
 * Endpoints:
 *   GET  /api/rates                          — latest cached rates with cache metadata
 *   GET  /api/rates/history?from=&to=&at=  — historical rate at a given timestamp
 *   GET  /api/currencies                    — list of supported currency codes
 *   GET  /api/quote?from=&to=&amount=       — FX quote (returns quoteId for verification)
 *   POST /api/quote/verify                  — verify a quote is still valid; returns currentRate
 */

import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import * as promClient from "prom-client";
import { randomUUID, randomInt } from "crypto";
import { z } from "zod";
import { URL } from "url";
import type { Redis } from "ioredis";
import {
  resolveRate,
  computeQuote,
  type ComputedQuote,
  type ResolvedRate,
} from "./quote-computation.js";
import { Queue, Worker } from "bullmq";
import {
  createFallbackTracker,
  startFallbackWarningLoop,
} from "./fallback-tracker.js";
import {
  validateEnvOrExit,
  registerErrorHandler,
  registerRequestId,
  registerServiceAuth,
  createErrorResponse,
  ErrorCodes,
  createLoggerOptions,
  registerTracing,
  buildHealthResponse,
  checkRedisPing,
  HEALTH_CHECK_TIMEOUT_MS,
  readServiceVersion,
  createRedisClient,
  waitForRedis,
  runStartupChecks,
  startRedisMemoryMonitor,
  startMetricsServer,
  RateOverrideBody,
  auditRouteAuthPolicy,
  installCrashHandlers,
} from "@bettapay/validation";
import { closeWorkerWithTimeout, trackActiveJob } from "@bettapay/worker-shutdown";
import {
  createHistoryQuerySchema,
  createQuoteQuerySchema,
  createVerifyQuoteBodySchema,
  resolveFxQuoteBodyLimit,
} from "./validation.js";
import {
  createVerifyQuoteHandler,
  type StoredQuote,
  type VerifyQuoteRouteBody,
} from "./quote-verify.js";
import {
  createCircuitBreakerRegistry,
  type CircuitBreakerState,
} from "./circuit-breaker.js";

const env = validateEnvOrExit(process.env, undefined, "fx-engine");
const PORT = Number(process.env.PORT ?? "3002");
const startTime = Date.now();
const SERVICE_VERSION = readServiceVersion(import.meta.url);
const VerifyQuoteBody = createVerifyQuoteBodySchema();

// ── Fallback / seed rates (issue #47) ──────────────────────────────────────
// Used on first startup before the external API responds, and whenever the
// API is unreachable so the service degrades gracefully.

const FALLBACK_RATES: Record<string, number> = {
  USDC: 1545.5,
  EURT: 1680.2,
  NGN: 1.0,
  XLM: 61.2,
};

const CURRENCY_DISPLAY_NAMES: Record<string, string> = {
  USDC: "USD Coin",
  EURT: "Euro Tether",
  NGN: "Nigerian Naira",
  XLM: "Stellar Lumens",
};

const SUPPORTED_CURRENCIES = Object.keys(FALLBACK_RATES);

// ── In-memory rate cache (issues #47 & #48) ────────────────────────────────

interface RateCache {
  rates: Record<string, number>;
  batchIds: Record<string, string>;
  cachedAt: number; // Unix ms timestamp
  rateCachedAt: Record<string, number>; // Unix ms timestamp per rate
}

const initialBatchId = randomUUID();
const initialTime = Date.now();
let cache: RateCache = {
  rates:    { ...FALLBACK_RATES },
  batchIds: Object.fromEntries(Object.keys(FALLBACK_RATES).map((c) => [c, initialBatchId])),
  cachedAt: initialTime,
  rateCachedAt: Object.fromEntries(Object.keys(FALLBACK_RATES).map((c) => [c, initialTime])),
};

/** @internal exported for testing only */
export function setRateCacheTimestampsForTesting(
  cachedAt: number,
  rateCachedAt: Record<string, number>,
): { cachedAt: number; rateCachedAt: Record<string, number> } {
  const prev = { cachedAt: cache.cachedAt, rateCachedAt: { ...cache.rateCachedAt } };
  cache.cachedAt = cachedAt;
  cache.rateCachedAt = { ...rateCachedAt };
  return prev;
}

// ── Computed pair-rate cache (issue #55) ───────────────────────────────────
// Avoids recomputing the same cross/inverse rate on every request.
// Keyed by "FROM_TO" (e.g. "USDC_EURT", "NGN_USDC").
// Entries expire after RATE_TTL_MS; the cache is also fully invalidated
// whenever base rates are refreshed via updateBaseRates().

const RATE_TTL_MS = 60_000;

interface ComputedRateEntry {
  rate: number;
  computedAt: number;
}

const computedRateCache = new Map<string, ComputedRateEntry>();

/**
 * Actively evict computed-rate entries older than RATE_TTL_MS (issue #615).
 *
 * `resolveRate` already refuses to *serve* an expired entry (it recomputes
 * live once `now - computedAt >= ttlMs`), but nothing previously removed the
 * stale entry itself: if base-rate refreshes keep failing (upstream outage),
 * `updateBaseRates` never runs `computedRateCache.clear()`, so every pair
 * ever queried sits in the map forever. Called once per refresh tick so the
 * map can't grow unbounded during a prolonged outage.
 */
function pruneExpiredComputedRates(now = Date.now()): void {
  for (const [key, entry] of computedRateCache) {
    if (now - entry.computedAt >= RATE_TTL_MS) {
      computedRateCache.delete(key);
    }
  }
}

function computeRate(
  from: string,
  to: string,
  baseRates: Record<string, number>,
): number {
  // NGN is the base (rate === 1.0), so all three cases collapse to one formula:
  //   direct  (X → NGN):  baseRates[from] / 1          = baseRates[from]
  //   inverse (NGN → X):  1              / baseRates[to]
  //   cross   (X → Y):    baseRates[from] / baseRates[to]
  return baseRates[from] / baseRates[to];
}

/**
 * Resolve a pair rate through the single cache-or-live path (issue #566).
 *
 * `now` is passed in so a caller that also timestamps the quote uses one
 * clock reading for the TTL check, the cache write and the quote expiry.
 * The returned `source` is the very decision this call made, so callers
 * never re-peek at the cache to label metrics.
 */
function resolvePairRate(from: string, to: string, now = Date.now()): ResolvedRate {
  return resolveRate({
    key: `${from}_${to}`,
    now,
    ttlMs: RATE_TTL_MS,
    readCache: (key) => computedRateCache.get(key),
    writeCache: (key, entry) => {
      computedRateCache.set(key, entry);
    },
    computeLive: () => {
      const fromBatch = cache.batchIds[from];
      const toBatch   = cache.batchIds[to];

      if (!fromBatch) {
        throw new Error(`No rate batch information for ${from}`);
      }
      if (!toBatch) {
        throw new Error(`No rate batch information for ${to}`);
      }

      if (fromBatch !== toBatch) {
        fastify.log.warn(
          { from, to, fromBatch, toBatch },
          'Cross-rate computed with rates from different fetch cycles',
        );
      }

      return computeRate(from, to, cache.rates);
    },
  });
}

function getOrComputeRate(from: string, to: string): number {
  return resolvePairRate(from, to).rate;
}

/**
 * Apply the deviation guard to fetched rates.
 * 
 * Validates that each fetched rate does not deviate more than maxDeviationBps
 * from the current cached rate. Rates that exceed the deviation threshold are
 * rejected and old rates are preserved.
 * 
 * @param fetched Record of newly fetched rates
 * @param baseRates Current cached rates to compare against
 * @param maxDeviationBps Maximum allowed deviation in basis points
 * @returns Object containing merged rates, newly fetched list, and rejected list
 */
function applyDeviationGuard(
  fetched: Record<string, number>,
  baseRates: Record<string, number>,
  maxDeviationBps: number,
): {
  merged: Record<string, number>;
  newlyFetched: string[];
  rejected: string[];
} {
  const merged: Record<string, number> = { ...baseRates };
  const newlyFetched: string[] = [];
  const rejected: string[] = [];

  for (const [asset, newRate] of Object.entries(fetched)) {
    const oldRate = baseRates[asset];
    
    // New asset or first fetch — accept without deviation check
    if (oldRate === undefined || oldRate <= 0) {
      merged[asset] = newRate;
      newlyFetched.push(asset);
      continue;
    }

    // Calculate deviation in basis points (bps)
    const deviationBps = (Math.abs(newRate - oldRate) / oldRate) * 10000;

    // Reject if deviation exceeds threshold
    if (deviationBps > maxDeviationBps) {
      rejected.push(
        `${asset}: ${oldRate} → ${newRate} (${deviationBps.toFixed(0)} bps > ${maxDeviationBps} max)`,
      );
      continue;
    }

    // Accept the new rate
    merged[asset] = newRate;
    newlyFetched.push(asset);
  }

  return { merged, newlyFetched, rejected };
}

// ── Rate history snapshots (issue #56) ───────────────────────────────────
// Snapshots are stored in a Redis Sorted Set (score = Unix ms timestamp).
// ZREVRANGEBYSCORE lets us find the closest snapshot at or before any point
// in time in O(log N). Entries older than SNAPSHOT_RETENTION_MS are pruned
// on each write.

// Assigned after Fastify is created so the error handler can use fastify.log.
// The definite-assignment assertion is safe: storeRateSnapshot is only called
// at runtime (never during synchronous module init), by which point redis is set.
let redis!: Redis;

const SNAPSHOT_KEY = "fx:rate_snapshots";
const SNAPSHOT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

async function storeRateSnapshot(rates: Record<string, number>, batchId?: string): Promise<void> {
  const now = Date.now();
  const cutoff = now - SNAPSHOT_RETENTION_MS;
  await redis
    .pipeline()
    .zadd(SNAPSHOT_KEY, now, JSON.stringify({ ts: now, rates, batchId }))
    .zremrangebyscore(SNAPSHOT_KEY, "-inf", cutoff)
    .exec();
}

function updateBaseRates(updated: Record<string, number>, batchId: string, newlyFetched?: string[]): void {
  const now = Date.now();
  for (const [currency, value] of Object.entries(updated)) {
    cache.rates[currency] = value;
    cache.batchIds[currency] = batchId;
    if (!newlyFetched || newlyFetched.includes(currency) || currency === 'NGN') {
      cache.rateCachedAt[currency] = now;
    }
  }
  cache.cachedAt = now;
  computedRateCache.clear();
  storeRateSnapshot({ ...cache.rates }, batchId).catch(() => {}); // Redis errors are non-fatal
}

// ── SSRF prevention (issue #1047) ──────────────────────────────────────────
// Private/reserved IP ranges and hosts that must not be fetched from.
// See https://github.com/nodejs/node-vuln-db and RFC 6724.

const PRIVATE_IP_RANGES = [
  /^10\./,
  /^172\.1[6-9]\./,
  /^172\.2[0-9]\./,
  /^172\.3[0-1]\./,
  /^192\.168\./,
  /^127\./,
  /^::1$/,
  /^fe80:/,
  /^fc00:/,
];

function isValidRateApiUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    const hostname = parsed.hostname.toLowerCase();

    // Reject non-HTTP(S) schemes
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }

    // Reject private/reserved IP ranges
    for (const range of PRIVATE_IP_RANGES) {
      if (range.test(hostname)) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

// ── Live rate refresh loop (issue #251) ────────────────────────────────────
//
// The external rates API (RATES_API_URL) is polled every RATES_REFRESH_INTERVAL_MS
// to keep cache.rates in sync with the source. On any failure the existing
// cache is preserved and the next interval retries — the fallback rates stay
// live until the next successful tick.
//
// The response shape is the CoinGecko `simple/price` payload:
//   { "<asset-id>": { "<vs-currency>": <price> } }
// e.g. { "usd-coin": { "ngn": 1545.5 } }
//
// We map the known asset ids to the keys in cache.rates (USDC, EURT, NGN).
// Any asset id missing from the response is left at its previous value.

const RATE_FETCH_TIMEOUT_MS = 10_000;
const ASSET_ID_TO_KEY: Record<string, string> = {
  "usd-coin": "USDC",
  "tether-eurt": "EURT",
  "stellar": "XLM",
  // NGN is the base currency (rate === 1.0) and not fetched.
};

let refreshIntervalHandle: ReturnType<typeof setInterval> | null = null;
let lastRefresh: {
  at: number;
  ok: boolean;
  durationMs: number;
  error?: string;
} | null = null;
let lastSuccessfulFetch: number | null = null;
let lastOverrideAt: number | null = null;
let fallbackStartTime: number | null = null;
const FX_FALLBACK_STATE_KEY = "fx:fallback_state";
const RATE_OVERRIDE_KEY = "fx:rate_override";

/**
 * Valid admin rate overrides currently persisted in Redis (if any).
 * Redis TTL clears expired overrides automatically.
 */
async function readRateOverrides(): Promise<Record<string, number>> {
  try {
    const raw = await redis.get(RATE_OVERRIDE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { rates?: Record<string, unknown> };
    const overrides: Record<string, number> = {};
    for (const [currency, rate] of Object.entries(parsed.rates ?? {})) {
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) continue;
      if (!SUPPORTED_CURRENCIES.includes(currency)) continue;
      overrides[currency] = rate;
    }
    return overrides;
  } catch {
    return {};
  }
}

/** Overlay persisted admin overrides so they survive refreshes on every replica. */
async function applyPersistedOverrides(rates: Record<string, number>): Promise<void> {
  const overrides = await readRateOverrides();
  for (const [currency, rate] of Object.entries(overrides)) {
    rates[currency] = rate;
  }
}

async function persistFallbackState(): Promise<void> {
  try {
    await redis.set(
      FX_FALLBACK_STATE_KEY,
      JSON.stringify({ lastSuccessfulFetch, fallbackStartTime }),
      "EX",
      86400,
    );
  } catch {
    // Non-fatal: in-memory fallback state remains available
  }
}

async function readSharedFallbackState(): Promise<{
  lastSuccessfulFetch: number | null;
  fallbackStartTime: number | null;
}> {
  try {
    const raw = await redis.get(FX_FALLBACK_STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as {
        lastSuccessfulFetch?: number | null;
        fallbackStartTime?: number | null;
      };
      return {
        lastSuccessfulFetch: parsed.lastSuccessfulFetch ?? lastSuccessfulFetch,
        fallbackStartTime: parsed.fallbackStartTime ?? fallbackStartTime,
      };
    }
  } catch {
    // Redis unavailable — use local state
  }
  return { lastSuccessfulFetch, fallbackStartTime };
}

const fxFallbackEventsTotal = new promClient.Counter({
  name: "fx_fallback_events_total",
  help: "Total number of fallback events triggered",
});

const fxFallbackActive = new promClient.Gauge({
  name: "fx_fallback_active",
  help: "Indicates if the system is currently in fallback mode (1 = fallback, 0 = live)",
});

// Sustained fallback raises an alert through the notifier (#883). The default
// notifier logs at error level so log-based alerting can pick it up.
const fallbackTracker = createFallbackTracker({
  counter: fxFallbackEventsTotal,
  gauge: fxFallbackActive,
  notifier: (alert) =>
    fastify.log.error(alert, "FX fallback alert: sustained fallback to seed rates"),
});

// ── Circuit breaker for CoinGecko API calls ────────────────────────────────
//
// Breakers are keyed per upstream route (see circuit-breaker.ts) so a failing
// route cannot open the breaker for the others. The threshold is hardcoded to
// 5 (spec requirement). The cooldown window is driven by
// CIRCUIT_BREAKER_COOLDOWN_MS (env, default 5 min).

export type { CircuitBreakerState };

const RATES_ROUTE = "coingecko";
const circuitBreakers = createCircuitBreakerRegistry();

function recordCircuitBreakerSuccess(log: {
  info: (obj: object, msg: string) => void;
}): void {
  circuitBreakers.recordSuccess(RATES_ROUTE, log);
}

function recordCircuitBreakerFailure(
  log: { info: (obj: object, msg: string) => void },
  _cooldownMs: number,
): void {
  circuitBreakers.recordFailure(RATES_ROUTE, log);
}

function getCircuitBreakerState(cooldownMs: number): CircuitBreakerState {
  return circuitBreakers.getState(RATES_ROUTE, cooldownMs);
}

async function fetchFromBackupProvider(): Promise<Record<string, number> | null> {
  if (!env.BACKUP_RATES_API_URL) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RATE_FETCH_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const res = await fetch(env.BACKUP_RATES_API_URL, {
      signal: controller.signal,
      headers: env.BACKUP_RATES_API_KEY ? { "X-API-Key": env.BACKUP_RATES_API_KEY } : undefined,
    });

    if (!res.ok) {
      fastify.log.warn({ status: res.status, url: env.BACKUP_RATES_API_URL }, 'Backup rates API error');
      return null;
    }

    const body = (await res.json()) as Record<string, Record<string, number>>;
    const fetched: Record<string, number> = {};

    for (const [assetId, byVs] of Object.entries(body)) {
      const key = ASSET_ID_TO_KEY[assetId];
      if (!key) continue;
      const value = byVs?.ngn;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
      fetched[key] = value;
    }

    if (Object.keys(fetched).length === 0) {
      fastify.log.warn({ body }, 'Backup rates API response had no recognised assets');
      return null;
    }

    fastify.log.info({ assets: Object.keys(fetched) }, 'Successfully fetched rates from backup provider');
    return fetched;
  } catch (err) {
    const e = err as Error;
    fastify.log.warn({ err: e.message }, 'Backup rates fetch failed');
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchBaseRates(): Promise<Record<string, number> | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RATE_FETCH_TIMEOUT_MS);
  const startedAt = Date.now();

  // Issue #1047 — Validate URL against SSRF (private/reserved hosts)
  if (!isValidRateApiUrl(env.RATES_API_URL)) {
    const msg = `RATES_API_URL failed SSRF validation: ${env.RATES_API_URL}`;
    fastify.log.error({ url: env.RATES_API_URL }, msg);
    lastRefresh = {
      at: Date.now(),
      ok: false,
      durationMs: Date.now() - startedAt,
      error: msg,
    };
    return null;
  }

  try {
    const res = await fetch(env.RATES_API_URL, { signal: controller.signal });
    if (!res.ok) {
      const msg = `RATES_API_URL responded ${res.status} ${res.statusText}`;
      fastify.log.warn({ status: res.status, url: env.RATES_API_URL }, msg);

      // Try backup provider on primary failure
      const backupResult = await fetchFromBackupProvider();
      if (backupResult) {
        lastRefresh = {
          at: Date.now(),
          ok: true,
          durationMs: Date.now() - startedAt,
        };
        lastSuccessfulFetch = Date.now();
        fallbackStartTime = null;
        fallbackTracker.recordLive();
        return backupResult;
      }

      lastRefresh = {
        at: Date.now(),
        ok: false,
        durationMs: Date.now() - startedAt,
        error: msg,
      };
      return null;
    }

    // Issue #1047 — Cap response body size before parsing JSON (OOM protection)
    const contentLength = res.headers.get("content-length");
    const MAX_BODY_BYTES = 1_000_000; // 1MB limit
    if (contentLength && parseInt(contentLength, 10) > MAX_BODY_BYTES) {
      const msg = `RATES_API_URL response too large: ${contentLength} bytes > ${MAX_BODY_BYTES}`;
      fastify.log.error({ contentLength, url: env.RATES_API_URL }, msg);
      lastRefresh = {
        at: Date.now(),
        ok: false,
        durationMs: Date.now() - startedAt,
        error: msg,
      };
      return null;
    }

    const body = (await res.json()) as Record<string, Record<string, number>>;
    const fetched: Record<string, number> = {};
    for (const [assetId, byVs] of Object.entries(body)) {
      const key = ASSET_ID_TO_KEY[assetId];
      if (!key) continue;
      const value = byVs?.ngn;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
        continue;
      fetched[key] = value;
    }
    if (Object.keys(fetched).length === 0) {
      const msg = "RATES_API_URL response had no recognised assets";
      fastify.log.warn({ body }, msg);

      // Try backup provider if primary returned no assets
      const backupResult = await fetchFromBackupProvider();
      if (backupResult) {
        lastRefresh = {
          at: Date.now(),
          ok: true,
          durationMs: Date.now() - startedAt,
        };
        lastSuccessfulFetch = Date.now();
        fallbackStartTime = null;
        fallbackTracker.recordLive();
        return backupResult;
      }

      lastRefresh = {
        at: Date.now(),
        ok: false,
        durationMs: Date.now() - startedAt,
        error: msg,
      };
      return null;
    }
    lastRefresh = {
      at: Date.now(),
      ok: true,
      durationMs: Date.now() - startedAt,
    };
    lastSuccessfulFetch = Date.now();
    fallbackStartTime = null;
    fallbackTracker.recordLive();
    void persistFallbackState();
    return fetched;
  } catch (err) {
    const e = err as Error;
    const msg =
      e.name === "AbortError"
        ? "RATES_API_URL fetch timed out"
        : `RATES_API_URL fetch failed: ${e.message}`;
    fastify.log.warn({ err: e.message }, msg);

    // Try backup provider on primary error
    const backupResult = await fetchFromBackupProvider();
    if (backupResult) {
      lastRefresh = {
        at: Date.now(),
        ok: true,
        durationMs: Date.now() - startedAt,
      };
      lastSuccessfulFetch = Date.now();
      fallbackStartTime = null;
      fallbackTracker.recordLive();
      return backupResult;
    }

    lastRefresh = {
      at: Date.now(),
      ok: false,
      durationMs: Date.now() - startedAt,
      error: msg,
    };
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// #388 — cache stampede protection constants
const RATE_FETCH_LOCK_KEY = "rate_fetch_lock:global";
const RATE_FETCH_LOCK_TTL_MS = 5_000;
const STAMPEDE_POLL_INTERVAL = 50; // ms between polls
const STAMPEDE_POLL_TIMEOUT = 5_000; // ms before giving up and fetching directly

// Acquire a SET NX lock in Redis. Returns the lock token if acquired, null otherwise.
async function acquireRateFetchLock(): Promise<string | null> {
  const token = randomUUID();
  const result = await redis
    .set(RATE_FETCH_LOCK_KEY, token, "PX", RATE_FETCH_LOCK_TTL_MS, "NX")
    .catch(() => null);
  return result === "OK" ? token : null;
}

async function releaseRateFetchLock(token: string): Promise<void> {
  // Only delete the key if we still own it (Lua for atomicity)
  const script = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end
  `;
  await redis.eval(script, 1, RATE_FETCH_LOCK_KEY, token).catch(() => {});
}

async function refreshTick(): Promise<void> {
  pruneExpiredComputedRates();
  try {
    // ── Issue #1046 — Check Redis snapshot freshness to prevent multi-instance stampede
    // If Redis already holds a fresher snapshot than our local cache, another
    // instance already refreshed — skip the upstream fetch and just sync locally.
    try {
      const redisMembers = await redis.zrevrangebyscore(
        SNAPSHOT_KEY,
        "+inf",
        "-inf",
        "LIMIT",
        0,
        1,
      );
      if (redisMembers.length) {
        const snapshot = JSON.parse(redisMembers[0]) as {
          ts: number;
          rates: Record<string, number>;
          batchId?: string;
        };
        if (snapshot.ts > cache.cachedAt) {
          fastify.log.info(
            { snapshotTs: snapshot.ts, localCachedAt: cache.cachedAt },
            "Redis has fresher snapshot; skipping upstream fetch (stampede prevention)",
          );
          // Warm local cache from Redis snapshot without clearing computed cache
          const validatedRates: Record<string, number> = {};
          for (const [currency, rate] of Object.entries(snapshot.rates)) {
            if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) continue;
            if (!SUPPORTED_CURRENCIES.includes(currency)) continue;
            validatedRates[currency] = rate;
          }
          if (Object.keys(validatedRates).length > 0) {
            await applyPersistedOverrides(validatedRates);
            // Keep the snapshot's batchId so cross-rates from this sync do not
            // look like mixed fetch cycles. updateBaseRates clears computedRateCache.
            updateBaseRates(validatedRates, snapshot.batchId ?? randomUUID());
          }
          return;
        }
      }
    } catch {
      // Redis errors are non-fatal; continue with normal refresh flow
    }

    // ── Circuit breaker gate ────────────────────────────────────────────────
    const cbState = getCircuitBreakerState(env.CIRCUIT_BREAKER_COOLDOWN_MS);

    if (cbState === "OPEN") {
      // Still in cooldown — skip fetch entirely to avoid log noise.
      return;
    }

    // HALF_OPEN: one probe is allowed; we log the intent so it is auditable.
    if (cbState === "HALF_OPEN") {
      // Log the probe intent for auditing purposes
      fastify.log.info(
        { consecutiveFailures: circuitBreakers.snapshot(RATES_ROUTE).consecutiveFailures },
        "Circuit breaker HALF_OPEN: probing CoinGecko",
      );
    }

    // #388 — attempt to acquire the distributed fetch lock
    const lockToken = await acquireRateFetchLock().catch(() => null);

    if (lockToken !== null) {
      // We hold the lock — perform the fetch
      try {
        const fetched = await fetchBaseRates();
        if (fetched) {
          const batchId = randomUUID();
          const maxDeviationBps = env.MAX_DEVIATION_BPS;
          const { merged, newlyFetched, rejected } = applyDeviationGuard(
            fetched,
            cache.rates,
            maxDeviationBps,
          );
          if (rejected.length > 0) {
            fastify.log.warn(
              { rejected, maxDeviationBps },
              "Rate deviation guard rejected rates; old rates preserved",
            );
          }
          await applyPersistedOverrides(merged);
          updateBaseRates(merged, batchId, newlyFetched);
          recordCircuitBreakerSuccess(fastify.log);
          fastify.log.info(
            {
              durationMs: lastRefresh?.durationMs,
              assets: Object.keys(fetched),
              rateBatchId: batchId,
              rejectedCount: rejected.length,
            },
            "FX rates refreshed",
          );
        } else {
          recordCircuitBreakerFailure(
            fastify.log,
            env.CIRCUIT_BREAKER_COOLDOWN_MS,
          );
          if (fallbackStartTime === null) {
            fallbackStartTime = Date.now();
            fastify.log.warn("Entering fallback FX rate mode");
            void persistFallbackState();
          }
          fallbackTracker.recordFallback();
        }
      } finally {
        await releaseRateFetchLock(lockToken);
      }
      return;
    }

    // Lock not acquired — another instance is fetching. Busy-poll the snapshot
    // store until the lock holder populates it or the timeout expires.
    const deadline = Date.now() + STAMPEDE_POLL_TIMEOUT;
    const snapshotBefore = cache.cachedAt;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, STAMPEDE_POLL_INTERVAL));
      if (cache.cachedAt > snapshotBefore) {
        fastify.log.info(
          "Stampede protection: another instance refreshed the rate cache",
        );
        return;
      }
    }

    // Lock holder may have failed — attempt fetch ourselves as fallback
    fastify.log.warn("Stampede poll timed out; falling back to direct fetch");
    const fetched = await fetchBaseRates();
    if (fetched) {
      const batchId = randomUUID();
      const maxDeviationBps = env.MAX_DEVIATION_BPS;
      const { merged, newlyFetched, rejected } = applyDeviationGuard(
        fetched,
        cache.rates,
        maxDeviationBps,
      );
      if (rejected.length > 0) {
        fastify.log.warn(
          { rejected, maxDeviationBps },
          "Rate deviation guard rejected rates (stampede fallback); old rates preserved",
        );
      }
      await applyPersistedOverrides(merged);
      updateBaseRates(merged, batchId, newlyFetched);
      recordCircuitBreakerSuccess(fastify.log);
    } else {
      recordCircuitBreakerFailure(fastify.log, env.CIRCUIT_BREAKER_COOLDOWN_MS);
      if (fallbackStartTime === null) {
        fallbackStartTime = Date.now();
        fastify.log.warn("Entering fallback FX rate mode");
        void persistFallbackState();
      }
      fallbackTracker.recordFallback();
    }
  } catch (err) {
    fastify.log.error({ err }, "Unexpected error in refresh tick");
  }
}

async function warmupCacheFromRedis(): Promise<void> {
  let loadedCount = 0;
  let discardedCount = 0;
  const now = Date.now();

  try {
    const members = await redis.zrevrangebyscore(
      SNAPSHOT_KEY,
      "+inf",
      "-inf",
      "LIMIT",
      0,
      1,
    );
    if (!members.length) {
      fastify.log.info(
        "No cached rate snapshot found in Redis; using fallback rates",
      );
      warmupStats = { loadedCount: 0, discardedCount: 0, timestamp: null };
      return;
    }

    const snapshot = JSON.parse(members[0]) as {
      ts: number;
      rates: Record<string, number>;
      batchId?: string;
    };
    const validatedRates: Record<string, number> = {};

    // Issue #340 — Validate each rate during warmup
    for (const [currency, rate] of Object.entries(snapshot.rates)) {
      // Validate: positive number
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
        fastify.log.warn(
          { currency, rate },
          "[FX] Warmup: discarding invalid rate (not a positive number)",
        );
        discardedCount++;
        continue;
      }

      // Validate: supported currency
      if (!SUPPORTED_CURRENCIES.includes(currency)) {
        fastify.log.warn(
          { currency, rate },
          "[FX] Warmup: discarding invalid rate (unsupported currency)",
        );
        discardedCount++;
        continue;
      }

      validatedRates[currency] = rate;
      loadedCount++;
    }

    // Validate: fetchedAt not in future
    if (snapshot.ts > now) {
      fastify.log.warn(
        {
          snapshotTime: new Date(snapshot.ts).toISOString(),
          currentTime: new Date(now).toISOString(),
        },
        "[FX] Warmup: snapshot timestamp is in the future; using fallback rates",
      );
      warmupStats = {
        loadedCount: 0,
        discardedCount: Object.keys(snapshot.rates).length,
        timestamp: new Date(snapshot.ts).toISOString(),
      };
      return;
    }

    // If all rates for all currencies were discarded, trigger immediate fetch
    if (Object.keys(validatedRates).length === 0) {
      fastify.log.warn(
        { loadedCount, discardedCount },
        "[FX] Warmup: all rates discarded; triggering immediate fetch",
      );
      warmupStats = {
        loadedCount,
        discardedCount,
        timestamp: new Date(snapshot.ts).toISOString(),
      };
      await refreshTick();
      return;
    }

    // Preserve the original cachedAt from the Redis snapshot instead of
    // overwriting it with Date.now() (issue #1045).
    const snapshotCachedAt = snapshot.ts;
    cache.rates = validatedRates;
    const warmupBatchId = snapshot.batchId ?? randomUUID();
    cache.batchIds = Object.fromEntries(
      Object.keys(validatedRates).map((c) => [c, warmupBatchId]),
    );
    // Keep existing rateCachedAt entries for validated currencies; unset others
    for (const [currency, rate] of Object.entries(validatedRates)) {
      if (!(currency in cache.rateCachedAt)) {
        cache.rateCachedAt[currency] = snapshotCachedAt;
      }
    }
    cache.cachedAt = snapshotCachedAt;
    computedRateCache.clear();
    // Do NOT write the warmed snapshot back to Redis — that would overwrite
    // the original cachedAt with Date.now(). The Redis snapshot is already
    // the source of truth; we only warm the in-memory cache.
    fastify.log.info(
      {
        timestamp: new Date(snapshot.ts).toISOString(),
        rates: validatedRates,
        loadedCount,
        discardedCount,
      },
      "Rate cache warmed up from Redis snapshot",
    );
  } catch (err) {
    const e = err as Error;
    fastify.log.warn(
      { err: e.message },
      "Failed to warm up cache from Redis; using fallback rates",
    );
    warmupStats = { loadedCount: 0, discardedCount: 0, timestamp: null };
  }
}

let fallbackWarningIntervalHandle: ReturnType<typeof setInterval> | null = null;

// Issue #340 — Warmup stats for admin endpoint
let warmupStats: {
  loadedCount: number;
  discardedCount: number;
  timestamp: string | null;
} = {
  loadedCount: 0,
  discardedCount: 0,
  timestamp: null,
};

function scheduleNextRefresh(): void {
  const base = env.RATES_REFRESH_INTERVAL_MS;
  const halfRange = Math.round(base * 0.25);
  const jitter = randomInt(-halfRange, halfRange + 1);
  const delay = base + jitter;

  fastify.log.info(
    { baseInterval: base, delay, jitter },
    "Scheduling next FX rate refresh",
  );

  refreshIntervalHandle = setTimeout(() => {
    refreshTick().finally(() => {
      if (refreshIntervalHandle !== null) {
        scheduleNextRefresh();
      }
    });
  }, delay);

  if (typeof refreshIntervalHandle.unref === "function") {
    refreshIntervalHandle.unref();
  }
}

function startRefreshLoop(): void {
  if (refreshIntervalHandle !== null) return;
  scheduleNextRefresh();
  fastify.log.info(
    { intervalMs: env.RATES_REFRESH_INTERVAL_MS, url: env.RATES_API_URL },
    "FX rate refresh loop started",
  );

  // Log warning every 5 minutes if in fallback mode (#236)
  if (fallbackWarningIntervalHandle === null) {
    fallbackWarningIntervalHandle = startFallbackWarningLoop({
      getStartTime: () => fallbackStartTime,
      warn: (ctx, msg) => fastify.log.warn(ctx, msg),
    }) as ReturnType<typeof setInterval>;
  }
}

// ── Quote storage (issue #57) ────────────────────────────────────────────
// Quotes are stored in Redis under fx:quote:<quoteId>.
//
// Two TTLs:
//   QUOTE_TTL_MS         — how long the rate is locked / valid (60 s, = RATE_TTL_MS)
//   QUOTE_CLEANUP_TTL_MS — how long the key lives in Redis    (10 min)
//
// The longer cleanup TTL lets POST /api/quote/verify return
// { valid: false, stale: true, currentRate } for expired-but-known quotes
// instead of a 404, so clients can see how much the rate has moved.

const QUOTE_TTL_MS = RATE_TTL_MS;
const QUOTE_CLEANUP_TTL_MS = 10 * 60 * 1000;
const QUOTE_KEY_PREFIX = "fx:quote:";

export const fastify = Fastify({
  logger: createLoggerOptions({ level: env.LOG_LEVEL }),
  // Explicit 1MB cap — matches api-gateway and settlement-engine so the limit
  // is auditable rather than relying on Fastify's implicit default.
  bodyLimit: 1_048_576,
});

installCrashHandlers(fastify.log);
registerRequestId(fastify);
// #386 — exponential backoff retry strategy
const redisHealthState: import('@bettapay/validation').RedisHealthState = {
  connected: false,
  errors: 0,
  reconnects: 0,
};

redis = createRedisClient(env.REDIS_URL, fastify.log, { healthState: redisHealthState });
redis.on("error", (err: any) =>
  fastify.log.warn({ err: err.message }, "Redis error in fx-engine"),
);
fastify.addHook("onClose", async () => {
  await redis.quit().catch(() => {});
});

/** @internal exported for testing only */
export function setRedisClientForTesting(client: any): any {
  const prev = redis;
  redis = client;
  return prev;
}

// ── Rate history cleanup job ──────────────────────────────────────────────
// BullMQ repeatable job that runs daily to purge rate history snapshots
// older than RATE_HISTORY_RETENTION_DAYS.  Re-reads the env var each run
// so operators can tune retention without a restart.

const redisConn = new URL(env.REDIS_URL);
const bullMqConnection = {
  host: redisConn.hostname,
  port: parseInt(redisConn.port || "6379", 10),
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  retryStrategy: (times: number) => {
    const delay = Math.min(Math.pow(2, times) * 100, 5_000);
    fastify.log.warn(
      { attempt: times, delayMs: delay },
      "BullMQ Redis connection retry (cleanup)",
    );
    return delay;
  },
};

const RATE_CLEANUP_LOCK_KEY = "rate_cleanup_lock:global";
const RATE_CLEANUP_LOCK_TTL_MS = 30_000;

async function acquireCleanupLock(): Promise<string | null> {
  const token = randomUUID();
  const result = await redis
    .set(RATE_CLEANUP_LOCK_KEY, token, "PX", RATE_CLEANUP_LOCK_TTL_MS, "NX")
    .catch(() => null);
  return result === "OK" ? token : null;
}

async function releaseCleanupLock(token: string): Promise<void> {
  const script = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end
  `;
  await redis.eval(script, 1, RATE_CLEANUP_LOCK_KEY, token).catch(() => {});
}

/**
 * Reads RATE_HISTORY_RETENTION_DAYS from the environment each invocation
 * (no restart required when the value changes) and purges rate history
 * snapshots older than the retention window from the Redis sorted set.
 *
 * @returns Number of entries removed.
 */
async function runRateHistoryCleanup(): Promise<number> {
  const lockToken = await acquireCleanupLock();
  if (!lockToken) {
    fastify.log.info("Rate history cleanup skipped (lock held by another instance)");
    return 0;
  }

  try {
    const retentionDays = parseInt(
      process.env.RATE_HISTORY_RETENTION_DAYS ?? "7",
      10,
    );
    const effectiveDays =
      Number.isFinite(retentionDays) && retentionDays >= 1 ? retentionDays : 7;
    const cutoff = Date.now() - effectiveDays * 24 * 60 * 60 * 1000;

    const purged = await redis.zremrangebyscore(SNAPSHOT_KEY, "-inf", cutoff);
    fastify.log.info(
      {
        purged,
        retentionDays: effectiveDays,
        cutoff: new Date(cutoff).toISOString(),
      },
      "Rate history cleanup completed",
    );
    return purged;
  } finally {
    await releaseCleanupLock(lockToken);
  }
}

const cleanupQueue = new Queue("rate-history-cleanup", {
  connection: bullMqConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 60_000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 50 },
  },
});

const cleanupWorker = new Worker(
  "rate-history-cleanup",
  async (_job) => {
    await runRateHistoryCleanup();
  },
  {
    connection: bullMqConnection,
    concurrency: 1,
    autorun: true,
  },
);

cleanupWorker.on("error", (err) => {
  fastify.log.error({ err: err.message }, "Rate history cleanup worker error");
});

const getActiveCleanupJob = trackActiveJob(cleanupWorker);

cleanupQueue.on("error", (err) => {
  fastify.log.error({ err: err.message }, "Rate history cleanup queue error");
});

fastify.register(cors, {
  origin: env.ALLOWED_ORIGINS,
});
fastify.register(rateLimit, { max: 200, timeWindow: 60 * 1000 });
registerErrorHandler(fastify);
registerServiceAuth(fastify, env.INTER_SERVICE_SECRET);
// Distributed tracing: log + propagate x-request-id / x-trace-id (#118).
registerTracing(fastify);

// ── Rate staleness helpers ───────────────────────────────────────────────────

function getRateSource(): "live" | "seed" {
  return lastSuccessfulFetch !== null ? "live" : "seed";
}

function logRateStalenessIfStale(
  log: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void },
  pair?: string,
): void {
  const now = Date.now();
  let maxStalenessSeconds = 0;
  let timestamp = cache.cachedAt;
  
  if (pair) {
    const [from, to] = pair.split('_');
    const fromAge = now - (cache.rateCachedAt[from] ?? cache.cachedAt);
    const toAge = now - (cache.rateCachedAt[to] ?? cache.cachedAt);
    if (fromAge > toAge) {
      maxStalenessSeconds = Math.floor(fromAge / 1000);
      timestamp = cache.rateCachedAt[from] ?? cache.cachedAt;
    } else {
      maxStalenessSeconds = Math.floor(toAge / 1000);
      timestamp = cache.rateCachedAt[to] ?? cache.cachedAt;
    }
  } else {
    for (const age of Object.values(cache.rateCachedAt)) {
      const staleness = Math.floor((now - age) / 1000);
      if (staleness > maxStalenessSeconds) {
        maxStalenessSeconds = staleness;
        timestamp = age;
      }
    }
  }

  const stalenessSeconds = maxStalenessSeconds;
  if (stalenessSeconds <= env.MAX_STALE_SECONDS) return;

  const source = getRateSource();
  const baseFields = {
    source,
    rateTimestamp: new Date(timestamp).toISOString(),
    stalenessSeconds,
    threshold: env.MAX_STALE_SECONDS,
  };
  const pairFields = pair ? { ...baseFields, currencyPair: pair } : baseFields;

  if (source === "live") {
    log.warn(
      pairFields,
      pair
        ? `Stale rate served for ${pair} (${stalenessSeconds}s old, source: live)`
        : `Stale rates served (${stalenessSeconds}s old, source: live)`,
    );
  } else {
    log.error(
      pairFields,
      pair
        ? `Stale rate served for ${pair} (${stalenessSeconds}s old, source: seed)`
        : `Stale rates served (${stalenessSeconds}s old, source: seed)`,
    );
  }
}

auditRouteAuthPolicy(fastify);

// Upstream health probes (gateway aggregation, Render) share the global
// 200/min bucket. Exempt so a traffic spike on another route cannot 429 the
// liveness probe and get the service killed.
fastify.get("/api/health", { config: { rateLimit: false } }, async (_request, reply) => {
  const [redisDep, sharedFallback] = await Promise.all([
    checkRedisPing(() => redis.ping(), HEALTH_CHECK_TIMEOUT_MS, redisHealthState),
    readSharedFallbackState(),
  ]);

  // Build health response from cached rate freshness + Redis state without
  // pinging external RATES_API_URL (CoinGecko) on every health probe (#1218).
  const health = buildHealthResponse({
    service: "fx-engine",
    version: SERVICE_VERSION,
    startTime,
    dependencies: [redisDep],
    upstream: [
      {
        name: "rates-api",
        status: "connected",
        details: {
          lastSuccessfulFetch: sharedFallback.lastSuccessfulFetch
            ? new Date(sharedFallback.lastSuccessfulFetch).toISOString()
            : null,
          fallbackActive: sharedFallback.fallbackStartTime !== null,
        },
      },
    ],
    criticalDependencyNames: ["redis"],
  });

  // Per-pair rate feed freshness (TTL-based status)
  const now = Date.now();
  const FEED_TTL_MS = env.RATES_REFRESH_INTERVAL_MS;

  const rateFeeds: Record<
    string,
    {
      status: "healthy" | "stale" | "down";
      lastUpdated: string;
      ageMs: number;
    }
  > = {};

  const rateKeys = Object.keys(cache.rates);
  if (rateKeys.length === 0) {
    for (const currency of Object.keys(FALLBACK_RATES)) {
      const ageMs = now - (cache.rateCachedAt[currency] ?? cache.cachedAt);
      rateFeeds[currency] = {
        status: "down",
        lastUpdated: new Date(cache.rateCachedAt[currency] ?? cache.cachedAt).toISOString(),
        ageMs,
      };
    }
  } else {
    for (const currency of rateKeys) {
      const ageMs = now - (cache.rateCachedAt[currency] ?? cache.cachedAt);
      let status: "healthy" | "stale" | "down";
      if (ageMs >= 2 * FEED_TTL_MS) {
        status = "down";
      } else if (ageMs >= FEED_TTL_MS) {
        status = "stale";
      } else {
        status = "healthy";
      }
      rateFeeds[currency] = {
        status,
        lastUpdated: new Date(cache.rateCachedAt[currency] ?? cache.cachedAt).toISOString(),
        ageMs,
      };
    }
  }

  const feedValues = Object.values(rateFeeds);
  const feedStatus: "healthy" | "degraded" | "down" = feedValues.some(
    (f) => f.status === "down",
  )
    ? "down"
    : feedValues.some((f) => f.status === "stale")
      ? "degraded"
      : "healthy";

  if (feedStatus === "down" && health.status !== "unhealthy") {
    health.status = "unhealthy";
  } else if (feedStatus === "degraded" && health.status === "healthy") {
    health.status = "degraded";
  }

  // Degrade to degraded if fallback mode has been active for >1 hour (#236)
  const ONE_HOUR_MS = 60 * 60 * 1000;
  let fallbackExceeded = false;
  if (
    sharedFallback.fallbackStartTime !== null &&
    Date.now() - sharedFallback.fallbackStartTime > ONE_HOUR_MS
  ) {
    fallbackExceeded = true;
    if (health.status !== "unhealthy") {
      health.status = "degraded";
    }
  }

  const ratesApi = health.upstream?.find((d) => d.name === "rates-api");
  if (ratesApi) {
    if (feedStatus === "down") {
      ratesApi.status = "disconnected";
    } else if (feedStatus === "degraded" && ratesApi.status === "connected") {
      // Dependency stays connected but overall health will be degraded
      ratesApi.status = "connected";
    }
    if (fallbackExceeded) {
      ratesApi.status = ratesApi.status === "connected" ? "connected" : ratesApi.status;
    }
    ratesApi.details = {
      ...(ratesApi.details ?? {}),
      latencyMs: lastRefresh?.durationMs ?? null,
      circuitBreakerState: circuitBreakers.snapshot(RATES_ROUTE).state,
    };
    if (fallbackExceeded) {
      ratesApi.details.fallbackModeDuration = "exceeded 1 hour";
    }
  }

  const statusCode = health.status === "unhealthy" ? 503 : 200;
  return reply.code(statusCode).send({ ...health, feedStatus, rateFeeds });
});

fastify.get("/api/rates", async (_request, _reply) => {
  logRateStalenessIfStale(fastify.log);
  const stale = Date.now() - cache.cachedAt > env.MAX_STALE_SECONDS * 1000;
  return {
    rates: cache.rates,
    updatedAt: new Date(cache.cachedAt).toISOString(),
    stale,
    source: fallbackStartTime !== null ? "seed" : stale ? "cache" : "live",
  };
});

fastify.get("/api/currencies", async (_request, _reply) => {
  return {
    currencies: SUPPORTED_CURRENCIES.map((code) => ({
      code,
      name: CURRENCY_DISPLAY_NAMES[code],
    })),
  };
});

// ── GET /api/admin/rates/status (#236) ─────────────────────────────────
// Admin endpoint showing rate fetch mode (live vs fallback), staleness, and duration.
// Also exposes the CoinGecko circuit breaker state (#CB).

fastify.get(
  "/api/admin/rates/status",
  {
    preValidation: [fastify.serviceAuth],
  },
  async (_request, _reply) => {
    const inFallback = fallbackStartTime !== null;
    const fallbackDurationMs =
      fallbackStartTime !== null ? Date.now() - fallbackStartTime : 0;
    const fallbackDurationMin = Math.round(fallbackDurationMs / 60000);

    // Evaluate cooldown expiry without side-effects (read-only snapshot)
    const circuitBreaker = circuitBreakers.snapshot(RATES_ROUTE);
    const cbSnapshot = {
      state: circuitBreaker.state,
      consecutiveFailures: circuitBreaker.consecutiveFailures,
      openedAt: circuitBreaker.openedAt
        ? new Date(circuitBreaker.openedAt).toISOString()
        : null,
      lastTransitionAt: new Date(circuitBreaker.lastTransitionAt).toISOString(),
      cooldownMs: env.CIRCUIT_BREAKER_COOLDOWN_MS,
      cooldownRemainingMs:
        circuitBreaker.state === "OPEN" && circuitBreaker.openedAt !== null
          ? Math.max(
              0,
              env.CIRCUIT_BREAKER_COOLDOWN_MS -
                (Date.now() - circuitBreaker.openedAt),
            )
          : 0,
    };

    // Per-pair rate staleness
    const now = Date.now();
    const source = getRateSource();
    const rateStaleness: Record<
      string,
      { source: "live" | "seed"; lastUpdated: string; stalenessSeconds: number; stale: boolean }
    > = {};
    for (const currency of Object.keys(cache.rates)) {
      const stalenessSeconds = Math.floor((now - (cache.rateCachedAt[currency] ?? cache.cachedAt)) / 1000);
      rateStaleness[currency] = {
        source,
        lastUpdated: new Date(cache.rateCachedAt[currency] ?? cache.cachedAt).toISOString(),
        stalenessSeconds,
        stale: stalenessSeconds > env.MAX_STALE_SECONDS,
      };
    }

    return {
      mode: inFallback ? "fallback" : "live",
      lastSuccessfulFetch: lastSuccessfulFetch
        ? new Date(lastSuccessfulFetch).toISOString()
        : null,
      fallbackActiveDuration: inFallback
        ? `${fallbackDurationMin} minutes`
        : null,
      fallbackActiveDurationMs: fallbackDurationMs,
      circuitBreaker: cbSnapshot,
      warmup: warmupStats,
      currentRates: cache.rates,
      updatedAt: new Date(cache.cachedAt).toISOString(),
      rateStaleness,
    };
  },
);

// ── POST /api/admin/rates/override ───────────────────────────────────────
// Admin override endpoint: bypasses the deviation guard and forces new rates
// into the cache. Requires a valid x-service-token.
// Persists the override to Redis so all replicas observe it, and resets
// fallbackStartTime when the override sets healthy rates (issue #1048).

fastify.post<{ Body: unknown }>(
  "/api/admin/rates/override",
  {
    preValidation: [fastify.serviceAuth],
  },
  async (request, reply) => {
    let body: z.infer<typeof RateOverrideBody>;
    try {
      body = RateOverrideBody.parse(request.body);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.VALIDATION_ERROR,
              "Invalid override body",
              err.issues,
            ),
          );
      }
      throw err;
    }

    lastOverrideAt = Date.now();

    // Store the override in Redis so all fx-engine replicas observe it
    await redis.set(
      RATE_OVERRIDE_KEY,
      JSON.stringify({ rates: body.rates, overriddenAt: lastOverrideAt }),
      "PX",
      24 * 60 * 60 * 1000, // 24h TTL
    ).catch(() => {}); // Redis errors are non-fatal

    // Update in-memory cache
    updateBaseRates({ ...cache.rates, ...body.rates }, randomUUID());

    // Reset fallbackStartTime when an override sets healthy rates (issue #1048)
    if (fallbackStartTime !== null && Object.keys(body.rates).length > 0) {
      // Check if the overridden rates are valid (positive, finite numbers)
      let allValid = true;
      for (const [, rate] of Object.entries(body.rates)) {
        if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
          allValid = false;
          break;
        }
      }
      if (allValid) {
        fallbackStartTime = null;
        fastify.log.warn("Admin override reset fallbackStartTime; rates are now live");
      }
    }

    fastify.log.warn(
      { rates: body.rates },
      "Admin override: rate deviation guard bypassed",
    );
    return {
      status: "ok",
      overriddenAt: new Date(lastOverrideAt).toISOString(),
      rates: body.rates,
    };
  },
);

// ── GET /api/quote (issues #48 & #49) ────────────────────────────────────

const QuoteQuerySchema = createQuoteQuerySchema(env.NODE_ENV);

// #911 — route-level ceiling for the POST quote body. Sourced from validated
// configuration so operators can tune it without changing code.
const FX_QUOTE_BODY_LIMIT_BYTES = resolveFxQuoteBodyLimit(
  env.FX_QUOTE_BODY_LIMIT_BYTES,
);

fastify.get(
  "/api/quote",
  {
    // Quotes are computed from the query string, so the body (if any) is not
    // used — but the same ceiling keeps an accidental payload from being
    // buffered without a bound.
    bodyLimit: FX_QUOTE_BODY_LIMIT_BYTES,
    config: {
      rateLimit: {
        max: 100,
        timeWindow: 60 * 1000,
      },
    },
  },
  async (request, reply) => {
    // Issue #342 — Track quote creation latency
    const quoteStartTime = Date.now();
    let cacheHit = false;

    let query: z.infer<typeof QuoteQuerySchema>;
    try {
      query = QuoteQuerySchema.parse(request.query);
    } catch (err) {
      if (err instanceof z.ZodError) {
        // #912 — an amount problem is reported as INVALID_AMOUNT (with the
        // field path in details) rather than the generic query code.
        const amountInvalid = err.issues.some(
          (issue) => issue.path[0] === "amount",
        );
        return reply
          .code(400)
          .send(
            createErrorResponse(
              amountInvalid ? ErrorCodes.INVALID_AMOUNT : ErrorCodes.INVALID_QUERY,
              amountInvalid ? "Invalid amount" : "Invalid query parameters",
              err.issues,
            ),
          );
      }
      throw err;
    }

    const from = query.from.toUpperCase();
    const to = query.to.toUpperCase();
    const amount = parseFloat(query.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ErrorCodes.INVALID_AMOUNT,
            "Amount must be greater than zero",
          ),
        );
    }

    // Validate that both currencies are supported (issue #49)
    const unsupported: string[] = [];
    if (!SUPPORTED_CURRENCIES.includes(from)) unsupported.push(from);
    if (!SUPPORTED_CURRENCIES.includes(to)) unsupported.push(to);

    if (unsupported.length > 0) {
      return reply.code(400).send(
        createErrorResponse(
          ErrorCodes.UNSUPPORTED_CURRENCY_PAIR,
          `Unsupported currency: ${unsupported.join(", ")}`,
          {
            unsupportedCurrencies: unsupported,
            supportedCurrencies: SUPPORTED_CURRENCIES,
          },
        ),
      );
    }

    if (from === to) {
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ErrorCodes.INVALID_QUERY,
            "from and to must be different currencies",
          ),
        );
    }

    const requestedBps =
      query.slippageBps !== undefined
        ? parseInt(query.slippageBps, 10)
        : env.DEFAULT_SLIPPAGE_BPS;
    const effectiveBps = Math.min(requestedBps, env.MAX_SLIPPAGE_BPS);

    // Issue #566 — one cache-or-live resolution, one computation, one rounding.
    // `resolvePairRate` reports whether it served a cached rate or fell back to
    // a live computation, so the #342 cache_hit label describes the very rate
    // this quote was built from rather than a separate, racy cache peek.
    const resolvedAt = Date.now();
    const resolved = resolvePairRate(from, to, resolvedAt);
    cacheHit = resolved.source === "cache";
    if (cacheHit) {
      fxQuoteCacheHitsTotal.inc();
    } else {
      fxQuoteCacheMissesTotal.inc();
    }
    logRateStalenessIfStale(fastify.log, `${from}_${to}`);

    const oldestPairCachedAt = Math.min(
      cache.rateCachedAt[from] ?? cache.cachedAt,
      cache.rateCachedAt[to] ?? cache.cachedAt,
    );
    const stalenessSeconds = Math.floor((resolvedAt - oldestPairCachedAt) / 1000);
    const isStale = stalenessSeconds > env.MAX_STALE_SECONDS;
    if (isStale) {
      reply.header("X-FX-Stale", "true");
    }

    const quote: ComputedQuote = computeQuote({
      from,
      to,
      amount: query.amount,
      rate: resolved.rate,
      rateSource: resolved.source,
      slippageBps: effectiveBps,
      createdAt: resolvedAt,
      quoteTtlMs: QUOTE_TTL_MS,
      rateBatchId: cache.batchIds[from] ?? '',
    });

    // Store quote so it can be verified later. If Redis is unavailable the
    // quote is still returned — clients just won't be able to call /verify.
    // The stored record reuses the computed quote verbatim: no field is
    // recomputed or re-rounded for storage.
    let quoteId: string | null = null;
    try {
      quoteId = randomUUID();
      const stored: StoredQuote = {
        quoteId,
        from: quote.from,
        to: quote.to,
        amount: quote.amount,
        result: quote.result,
        rate: quote.rate,
        slippageBps: quote.slippageBps,
        issuedAt: quote.createdAt,
        expiresAt: quote.expiresAt,
        rateBatchId: quote.rateBatchId,
        unroundedRate: resolved.rate,
      };
      await redis.set(
        `${QUOTE_KEY_PREFIX}${quoteId}`,
        JSON.stringify(stored),
        "PX",
        QUOTE_CLEANUP_TTL_MS,
      );
    } catch (err) {
      fxQuoteCacheWriteFailuresTotal.inc();
      fastify.log.warn(
        { err },
        "Failed to store quote; quote will not be verifiable",
      );
      quoteId = null;
    }

    // Issue #342 — Record quote creation latency
    const quoteDuration = Date.now() - quoteStartTime;
    fxQuoteCreationDurationHistogram.observe(
      { cache_hit: cacheHit ? "true" : "false" },
      quoteDuration,
    );

    return {
      quoteId,
      from: quote.from,
      to: quote.to,
      amount: quote.amount,
      result: quote.result,
      rate: quote.rate,
      slippageBps: quote.slippageBps,
      slippageLimit: quote.slippageLimit,
      stale:         isStale,
      cachedAt:      new Date(cache.cachedAt).toISOString(),
      expiresAt:     new Date(quote.expiresAt).toISOString(),
      rateBatchId:   quote.rateBatchId,
    };
  },
);

// ── GET /api/rates/history (issue #56) ───────────────────────────────────

const HistoryQuerySchema = createHistoryQuerySchema(env.NODE_ENV);

fastify.get(
  "/api/rates/history",
  {
    config: {
      rateLimit: {
        max: 100,
        timeWindow: 60 * 1000,
      },
    },
  },
  async (request, reply) => {
    let query: z.infer<typeof HistoryQuerySchema>;
    try {
      query = HistoryQuerySchema.parse(request.query);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.INVALID_QUERY,
              "Invalid query parameters",
              err.issues,
            ),
          );
      }
      throw err;
    }

    const from = query.from.toUpperCase();
    const to = query.to.toUpperCase();

    const unsupported: string[] = [];
    if (!SUPPORTED_CURRENCIES.includes(from)) unsupported.push(from);
    if (!SUPPORTED_CURRENCIES.includes(to)) unsupported.push(to);

    if (unsupported.length > 0) {
      return reply.code(400).send(
        createErrorResponse(
          ErrorCodes.UNSUPPORTED_CURRENCY_PAIR,
          `Unsupported currency: ${unsupported.join(", ")}`,
          {
            unsupportedCurrencies: unsupported,
            supportedCurrencies: SUPPORTED_CURRENCIES,
          },
        ),
      );
    }

    if (from === to) {
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ErrorCodes.INVALID_QUERY,
            "from and to must be different currencies",
          ),
        );
    }

    const atMs = query.at ? new Date(query.at).getTime() : Date.now();
    if (isNaN(atMs)) {
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ErrorCodes.INVALID_QUERY,
            "at must be a valid ISO 8601 timestamp",
          ),
        );
    }

    let members: string[];
    try {
      members = await redis.zrevrangebyscore(
        SNAPSHOT_KEY,
        atMs,
        "-inf",
        "LIMIT",
        0,
        1,
      );
    } catch (err) {
      fastify.log.warn({ err }, "Failed to read rate history from Redis");
      return reply
        .code(503)
        .send(
          createErrorResponse(
            "SERVICE_UNAVAILABLE",
            "Rate history store unavailable",
          ),
        );
    }

    if (!members.length) {
      return reply
        .code(404)
        .send(
          createErrorResponse(
            ErrorCodes.NOT_FOUND,
            "No rate snapshot found at or before the requested time",
          ),
        );
    }

    let snapshot: { ts: number; rates: Record<string, number> };
    try {
      const parsed = JSON.parse(members[0]) as {
        ts?: unknown;
        rates?: unknown;
      };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.ts !== "number" ||
        !parsed.rates ||
        typeof parsed.rates !== "object"
      ) {
        throw new Error("Invalid rate snapshot shape");
      }
      snapshot = parsed as { ts: number; rates: Record<string, number> };
    } catch (err) {
      fastify.log.error({ err }, "Corrupt rate snapshot in Redis");
      return reply
        .code(500)
        .send(
          createErrorResponse(
            ErrorCodes.INTERNAL_ERROR,
            "Corrupt rate snapshot data",
          ),
        );
    }

    if (!(from in snapshot.rates) || !(to in snapshot.rates)) {
      return reply
        .code(404)
        .send(
          createErrorResponse(
            ErrorCodes.NOT_FOUND,
            "No rate data for the requested pair at the given time",
          ),
        );
    }

    const rate = computeRate(from, to, snapshot.rates);

    return {
      from,
      to,
      rate: rate.toFixed(8),
      at: new Date(snapshot.ts).toISOString(),
    };
  },
);

// ── POST /api/quote/verify (issue #57) ───────────────────────────────────

fastify.post<{ Body: VerifyQuoteRouteBody }>(
  "/api/quote/verify",
  {
    // #911 — reject oversized JSON before parsing it. The shared error
    // handler turns Fastify's 413 into the typed PAYLOAD_TOO_LARGE envelope.
    bodyLimit: FX_QUOTE_BODY_LIMIT_BYTES,
    config: {
      rateLimit: {
        max: 100,
        timeWindow: 60 * 1000,
      },
    },
  },
  async (request, reply) => {
    let body: z.infer<typeof VerifyQuoteBody>;
    try {
      body = VerifyQuoteBody.parse(request.body);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.INVALID_QUERY,
              "Invalid request body",
              err.issues,
            ),
          );
      }
      throw err;
    }

    const raw = await redis.get(`${QUOTE_KEY_PREFIX}${body.quoteId}`);
    if (!raw) {
      return reply
        .code(404)
        .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Quote not found"));
    }

    const stored = JSON.parse(raw) as StoredQuote;
    const now = Date.now();

    // Quote age validation — prefer the persisted issuedAt so a quote can be
    // verified immediately after it is created (no artificial minimum age).
    const issuedAt = stored.issuedAt ?? stored.expiresAt - QUOTE_TTL_MS;
    const quoteAge = now - issuedAt;
    if (quoteAge > env.QUOTE_MAX_LIFETIME_MS) {
      return reply
        .code(400)
        .send(createErrorResponse(ErrorCodes.QUOTE_TOO_OLD, "Quote too old"));
    }

    const currentRate = getOrComputeRate(stored.from, stored.to);
    const slippageBps = stored.slippageBps ?? env.DEFAULT_SLIPPAGE_BPS;
    const rateBatchId = cache.batchIds[stored.from] ?? '';
    const quotedRate = stored.unroundedRate ?? parseFloat(stored.rate);

    // Validate expiry first (required in both live and fallback modes)
    if (now > stored.expiresAt) {
      return {
        valid: false,
        stale: true,
        quoteId: stored.quoteId,
        fallbackAccepted: fallbackStartTime !== null,
        from: stored.from,
        to: stored.to,
        rate: stored.rate,
        currentRate: currentRate.toFixed(8),
        slippageBps,
        slippageLimit: (slippageBps / 10_000).toFixed(4),
        expiresAt:     new Date(stored.expiresAt).toISOString(),
        rateBatchId,
      };
    }

    // Validate rate drift in both live and fallback modes
    // Admin overrides should be respected even in fallback
    const deviation =
      (Math.abs(currentRate - quotedRate) / quotedRate) * 10000;
    const valid = deviation <= slippageBps;

    return {
      valid,
      stale: !valid,
      quoteId: stored.quoteId,
      fallbackAccepted: fallbackStartTime !== null,
      from: stored.from,
      to: stored.to,
      rate: stored.rate,
      currentRate: currentRate.toFixed(8),
      slippageBps,
      slippageLimit: (slippageBps / 10_000).toFixed(4),
      expiresAt:     new Date(stored.expiresAt).toISOString(),
      rateBatchId,
    };
  },
);

// ── Start ──────────────────────────────────────────────────────────────────

// Assigned inside start() so importing this module does not bind the metrics port.
let metricsServer: ReturnType<typeof startMetricsServer> | null = null;

let shuttingDown = false;
let redisMemoryMonitorHandle: { stop: () => void } | null = null;
let gaugeUpdateIntervalHandle: ReturnType<typeof setInterval> | null = null;

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;

  fastify.log.info(`Received ${signal}, shutting down gracefully...`);

  // #752 — force-exit timeout: if the close sequence hangs for >30s,
  // exit hard so the container/orchestrator can reclaim resources.
  const FORCE_EXIT_MS = 30_000;
  const forceExit = setTimeout(() => {
    fastify.log.error("FX shutdown timed out — forcing exit");
    process.exit(1);
  }, FORCE_EXIT_MS);
  forceExit.unref?.();

  try {
    if (refreshIntervalHandle !== null) {
      clearTimeout(refreshIntervalHandle);
      refreshIntervalHandle = null;
    }
    if (fallbackWarningIntervalHandle !== null) {
      clearInterval(fallbackWarningIntervalHandle);
      fallbackWarningIntervalHandle = null;
    }
    if (redisMemoryMonitorHandle !== null) {
      redisMemoryMonitorHandle.stop();
      redisMemoryMonitorHandle = null;
    }
    if (gaugeUpdateIntervalHandle !== null) {
      clearInterval(gaugeUpdateIntervalHandle);
      gaugeUpdateIntervalHandle = null;
    }
    // #753 — drain active jobs and bound worker.close() with a timeout so a
    // wedged connection cannot block the entire shutdown sequence.
    await closeWorkerWithTimeout(
      cleanupWorker,
      "fx-rate-history-cleanup",
      fastify.log,
      getActiveCleanupJob,
    );
    await cleanupQueue.close();
    await fastify.close();
    await redis.quit().catch(() => {});
    if (metricsServer !== null) {
      const server = metricsServer;
      metricsServer = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    fastify.log.error(err, "Error during shutdown");
    clearTimeout(forceExit);
    process.exit(1);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ── Prometheus metrics endpoint (#387) ────────────────────────────────────
// collectDefaultMetrics() and the metrics listener are started inside start()
// so importing this module (e.g. from tests) does not bind the metrics port.

const redisMemoryGauge = new promClient.Gauge({
  name: "redis_memory_usage_bytes",
  help: "Current Redis memory usage in bytes (used_memory from INFO memory)",
});
const redisEvictedCounter = new promClient.Counter({
  name: "redis_evicted_keys_total",
  help: "Total number of keys evicted from Redis (evicted_keys from INFO stats)",
});

// Issue #342 — Quote creation latency tracking
const fxQuoteCreationDurationHistogram = new promClient.Histogram({
  name: "fx_quote_creation_duration_milliseconds",
  help: "Duration of FX quote creation in milliseconds",
  labelNames: ["cache_hit"] as const,
  buckets: [1, 2, 5, 10, 20, 50, 100],
});

// Issue #891 — FX quote cache hit/miss counters
const fxQuoteCacheHitsTotal = new promClient.Counter({
  name: "fx_quote_cache_hits_total",
  help: "Total number of FX quote resolutions served from the rate cache",
});
const fxQuoteCacheMissesTotal = new promClient.Counter({
  name: "fx_quote_cache_misses_total",
  help: "Total number of FX quote resolutions that required a live rate computation",
});
// Issue #1049 — FX quote cache write failure counter
export const fxQuoteCacheWriteFailuresTotal = new promClient.Counter({
  name: "fx_quote_cache_write_failures_total",
  help: "Total number of failures persisting FX quotes to Redis",
});

const start = async () => {
  try {
    await runStartupChecks({
      service: "fx-engine",
      version: SERVICE_VERSION,
      logger: fastify.log,
      checks: [
        {
          name: "redis",
          fn: () => waitForRedis(redis, fastify.log),
          critical: true,
        },
        {
          name: "bullmq",
          fn: async () => {
            const counts = await cleanupQueue.getJobCounts();
            fastify.log.info({ counts }, "BullMQ queue reachable");
          },
          critical: true,
        },
      ],
    });

    // Warm up cache from latest Redis snapshot (#232)
    await warmupCacheFromRedis();
    // Honor admin rate overrides persisted in Redis so they apply on every replica.
    {
      const overrides = await readRateOverrides();
      if (Object.keys(overrides).length > 0) {
        Object.assign(cache.rates, overrides);
        fastify.log.warn({ rates: overrides }, "Applied persisted admin rate overrides");
      }
    }
    // Seed the snapshot store so history is queryable from the very first request
    await storeRateSnapshot(cache.rates).catch((err) => {
      fastify.log.warn({ err }, "Failed to store initial rate snapshot");
    });
    // First refresh before we start serving: if it succeeds, cache is
    // updated; if it fails, we keep the FALLBACK_RATES seed.
    await refreshTick();

    // Verify minimum fill ratio on startup (#499)
    const validRateCount = Object.values(cache.rates).filter(
      (r) => typeof r === "number" && Number.isFinite(r) && r > 0,
    ).length;
    if (validRateCount === 0) {
      throw new Error(
        "[FX] Fatal: Startup cache warmup failed — all rate sources unavailable and rate cache is empty. Refusing to serve empty rates.",
      );
    }

    startRefreshLoop();

    // #387 — Redis memory monitoring: update prom gauges every 30 s
    redisMemoryMonitorHandle = startRedisMemoryMonitor(redis, fastify.log, {
      intervalMs: 30_000,
      warnThresholdRatio: 0.8,
    });

    // Schedule the daily rate history cleanup repeatable job.
    // The job key is static so re-deployments don't duplicate the schedule.
    await cleanupQueue.add(
      "daily-cleanup",
      {},
      {
        repeat: { pattern: "0 0 * * *" },
        jobId: "rate-history-cleanup-daily",
      },
    );
    fastify.log.info(
      "Rate history cleanup repeatable job scheduled (daily at midnight)",
    );

    // Wire up gauge updates alongside the shared logger-based monitor
    let lastEvictedKeys = 0;
    gaugeUpdateIntervalHandle = setInterval(async () => {
      try {
        const [memInfo, statsInfo] = await Promise.all([
          redis.info("memory"),
          redis.info("stats"),
        ]);
        const usedMemMatch = memInfo.match(/^used_memory:(\d+)/m);
        const evictedMatch = statsInfo.match(/^evicted_keys:(\d+)/m);
        if (usedMemMatch) redisMemoryGauge.set(parseInt(usedMemMatch[1], 10));
        if (evictedMatch) {
          const evictedKeys = parseInt(evictedMatch[1], 10);
          const delta = evictedKeys - lastEvictedKeys;
          lastEvictedKeys = evictedKeys;
          if (delta > 0) redisEvictedCounter.inc(delta);
        }
      } catch {
        // non-fatal
      }
    }, 30_000);

    // Served on its own port (see startMetricsServer), not on the
    // application port — keeps the scrape endpoint unauthenticated without
    // exposing it alongside application traffic.
    promClient.collectDefaultMetrics();
    metricsServer = startMetricsServer({
      appPort: PORT,
      metricsPort: env.METRICS_PORT,
      contentType: promClient.register.contentType,
      getMetrics: () => promClient.register.metrics(),
      log: fastify.log,
      scrapeToken: env.METRICS_SCRAPE_TOKEN,
    });

    await fastify.listen({ port: PORT, host: "0.0.0.0" });
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};
start();
