/**
 * @bettapay/webhook-delivery
 *
 * Shared, production-grade webhook delivery built on BullMQ.
 *
 * Both the indexer and the settlement engine need to deliver HTTP POST
 * payloads to merchant-registered URLs with reliable retry semantics.
 * Previously the settlement engine used a hand-rolled `sendWebhookWithRetries`
 * that blocked the BullMQ worker thread during back-off sleeps and offered
 * no persistence, no dead-letter handling, and no observability.  This
 * package replaces both implementations with a single, queue-backed approach.
 * Provides fail-closed deduplication, dead-letter archiving, and delivery reliability.
 *
 * Design
 * ──────
 *  createWebhookQueue(name, connection, opts?)
 *    Returns a configured BullMQ Queue ready to accept `WebhookJobData` jobs.
 *    Callers enqueue a job; the worker does all retrying.
 *
 *  createWebhookWorker(queueName, connection, opts?)
 *    Returns a BullMQ Worker that processes `WebhookJobData` jobs.
 *    Delivery uses a 5 s AbortController timeout per attempt.
 *    BullMQ's own exponential back-off handles retry scheduling — no
 *    in-process `setTimeout` sleeping required.
 *
 *    Custom headers: pass `headers` on `WebhookJobData` to have the worker
 *    send merchant-specific headers (idempotency keys, bearer tokens, etc.)
 *    with every attempt.  Because they're part of the persisted job data,
 *    the same headers are sent on retries — not just the initial attempt.
 *    `Content-Type` and `X-BettaPay-Signature` can't be overridden this way.
 *
 * Retry / back-off
 * ────────────────
 *  Default: 5 attempts, exponential back-off starting at 1 000 ms.
 *  Attempt 1 → immediate, attempt 2 → ~1 s, attempt 3 → ~2 s, …
 *  These defaults match the indexer's original inline queue config and
 *  replace the settlement engine's manual loop.
 *
 * Migration / in-flight jobs
 * ──────────────────────────
 *  Queues are named.  The indexer previously used 'indexer-webhooks';
 *  the settlement engine had no persistent queue.  When deploying:
 *
 *  1. Indexer: pass `name: 'indexer-webhooks'` to createWebhookQueue /
 *     createWebhookWorker so existing in-flight jobs in Redis are picked up
 *     by the new worker without data loss.
 *
 *  2. Settlement engine: a fresh queue name (e.g. 'settlement-webhooks')
 *     is fine — the old code had no persistence so there are no in-flight
 *     jobs to migrate.
 *
 * Usage
 * ─────
 *  import { createWebhookQueue, createWebhookWorker } from '@bettapay/webhook-delivery';
 *
 *  const queue  = createWebhookQueue('my-webhooks', redisConnection);
 *  const worker = createWebhookWorker('my-webhooks', redisConnection, { logger });
 *
 *  // Enqueue a delivery
 *  await queue.add('deliver', { url: 'https://merchant.example/hook', event: { ... } });
 *
 *  // Cleanup on shutdown
 *  await worker.close();
 *  await queue.close();
 */

import { Queue, Worker, type ConnectionOptions, type WorkerOptions, type QueueOptions } from 'bullmq';
import crypto from 'crypto';
import dns from 'node:dns';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import client from 'prom-client';
import { isPrivateOrRestrictedIp, stripIpv6Brackets } from '@bettapay/validation';

/**
 * Prometheus histogram recording webhook delivery duration in seconds (#897).
 * Labels series to distinguish successful from failed deliveries and attempts.
 * Buckets cover the expected retry and timeout window (0.05 s to 10 s).
 */
export const webhookDeliveryDurationSeconds: client.Histogram<string> =
  (client.register.getSingleMetric('webhook_delivery_duration_seconds') as client.Histogram<string>) ??
  new client.Histogram({
    name: 'webhook_delivery_duration_seconds',
    help: 'Webhook delivery duration in seconds partitioned by status and attempt',
    labelNames: ['status', 'attempt'],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
  });

// ── Public types ──────────────────────────────────────────────────────────────

/** Payload for every webhook delivery job. */
export interface WebhookJobData {
  /** Stable, deterministic identifier for the source event. */
  eventId?: string;
  /** Optional webhook subscription identifier for re-fetching credentials on replay. */
  subscriptionId?: string;
  /** Distributed trace id for correlating webhook delivery across services. */
  traceId?: string;
  /** The HTTPS (or HTTP in dev) URL to POST to. */
  url: string;
  /** Arbitrary JSON-serialisable event payload. */
  event: Record<string, unknown>;
  /** Optional HMAC signing secret.  When present the worker includes an
   *  X-BettaPay-Signature header so the merchant can verify authenticity. */
  signingSecret?: string;
  /** Semantic version of the event payload structure. */
  version?: string;
  /**
   * Optional per-subscription custom headers (e.g. merchant-specific
   * idempotency or auth headers) to send with every delivery attempt.
   *
   * Because these live on `WebhookJobData`, BullMQ persists them as part of
   * the job — the same headers are replayed on every retry attempt, not just
   * the first.  `Content-Type`, `X-BettaPay-Signature`, `Host` and
   * `Content-Length` are reserved and
   * cannot be overridden this way (checked case-insensitively) so a
   * misconfigured or malicious header set can't spoof the HMAC signature or
   * change how the body is interpreted.
   */
  headers?: Record<string, string>;
}

/**
 * Header names the worker always controls; custom headers cannot override them.
 * `host` and `content-length` are transport-level — letting a merchant set them
 * would corrupt or misroute the outbound request (#1093).
 */
const RESERVED_HEADER_NAMES = new Set(['content-type', 'x-bettapay-signature', 'host', 'content-length']);

/** True if `name` is a reserved header that custom webhook headers may not set (case-insensitive). */
export function isReservedHeaderName(name: string): boolean {
  return RESERVED_HEADER_NAMES.has(name.toLowerCase());
}

/** Subset of a logger that the worker uses for structured output. */
export interface WebhookLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** Options accepted by createWebhookQueue. */
export interface WebhookQueueOptions {
  /** Number of completed jobs to keep in Redis (default 100). */
  removeOnCompleteCount?: number;
  /**
   * Number of failed jobs to keep in Redis for inspection (default 500).
   * Set to `false` to keep ALL failed jobs (useful for dead-letter patterns).
   */
  removeOnFail?: false | number;
  /** Number of delivery attempts before the job is marked failed (default 5). */
  attempts?: number;
  /** Initial back-off delay in milliseconds for exponential retry (default 1000). */
  backoffDelay?: number;
  /** Any additional BullMQ QueueOptions to pass through. */
  queueOptions?: Partial<QueueOptions>;
}

/** Minimal Redis client interface for webhook deduplication. */
export interface DedupRedis {
  set(key: string, value: string, mode: string, duration: string, flag: string): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
}

/** Options accepted by createWebhookWorker. */
export interface WebhookWorkerOptions {
  /** Per-attempt HTTP timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** 
   * Worker concurrency — how many jobs run in parallel.
   * Defaults to WEBHOOK_CONCURRENCY env var if set, otherwise 10.
   * Can be overridden per-worker for fine-tuned control (#516).
   */
  concurrency?: number;
  /** Optional structured logger.  If omitted all logging is suppressed. */
  logger?: WebhookLogger;
  /** Injectable fetch implementation — used by tests to avoid real HTTP. */
  fetchImpl?: typeof fetch;
  /** Injectable DNS resolver for delivery-time IP revalidation (#1261) —
   *  used by tests to avoid real DNS lookups. Defaults to
   *  `dns.promises.lookup(hostname, { all: true })`. */
  dnsResolve?: (hostname: string) => Promise<{ address: string }[]>;
  /** Optional Redis client for webhook deduplication.  When set together with
   *  an eventId on the job, the worker takes a short-lived in-flight lock
   *  (`webhook_inflight:{eventId}`) before dispatch and skips the delivery if
   *  the lock is held or `webhook_sent:{eventId}` already exists.  The
   *  `webhook_sent` marker (1-hour TTL) is only written after the merchant
   *  endpoint returns 2xx, so failed attempts remain retryable (#1092). */
  redis?: DedupRedis;
  /** Optional dead-letter queue or archive queue to route permanently failed jobs. */
  deadLetterQueue?: Queue<WebhookJobData> | { add: (name: string, data: WebhookJobData) => Promise<unknown> };
  /** Any additional BullMQ WorkerOptions to pass through. */
  workerOptions?: Partial<WorkerOptions>;
}

// ── Defaults ──────────────────────────────────────────────────────────────────

export const WEBHOOK_DEFAULTS = {
  attempts: 5,
  backoffDelay: 1_000,
  concurrency: 10,
  timeoutMs: 5_000,
  removeOnCompleteCount: 100,
  removeOnFailCount: 500,
  sentTtlMs: 3_600_000,
} as const;

/**
 * Resolves webhook worker concurrency from environment or default.
 * 
 * Checks WEBHOOK_CONCURRENCY env var first; falls back to default of 10.
 * This allows operators to tune concurrency without code changes (#516).
 * 
 * @param defaultValue  Fallback if env var is unset or invalid (default: 10)
 * @returns             Resolved concurrency value
 */
export function resolveWebhookConcurrency(defaultValue = WEBHOOK_DEFAULTS.concurrency): number {
  const envValue = process.env.WEBHOOK_CONCURRENCY;
  if (envValue) {
    const parsed = parseInt(envValue, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return defaultValue;
}
// ── Canonical JSON serialization ─────────────────────────────────────────────

/**
 * Serializes any JSON-serialisable value into a canonical, deterministic string.
 *
 * `JSON.stringify` emits object keys in insertion order, so two semantically
 * identical payloads can produce different byte strings — e.g. after a
 * parse → log/store → re-stringify round-trip, or when keys were inserted in
 * a different order.  Signing those strings yields different HMACs, which is
 * why a signature computed over `JSON.stringify(payload)` breaks the moment
 * the payload is reserialized anywhere between signing and verification.
 *
 * `canonicalize` removes that fragility:
 *
 *  - object keys are sorted lexicographically, recursively
 *  - no insignificant whitespace is emitted
 *  - array element order is preserved (arrays are ordered by definition)
 *  - strings/numbers/booleans/null serialize exactly as JSON.stringify does
 *  - Date instances serialize as ISO-8601 strings (as JSON.stringify does)
 *
 * Semantically identical payloads therefore always produce byte-identical
 * output, so signer and verifier can always agree on the exact string the
 * HMAC was computed over — even after arbitrary reserialization.
 *
 * @param value Any JSON-serialisable value (e.g. the result of JSON.parse,
 *              or an object literal containing only JSON-safe data).
 * @returns The canonical JSON string.
 */
export function canonicalize(value: unknown): string {
  return serializeCanonical(value);
}

function serializeCanonical(value: unknown): string {
  if (value === null) return 'null';
  // Dates have no own enumerable keys, so without this they would collapse to
  // '{}' and silently drop timestamps from signed payloads (#1094). Mirror
  // JSON.stringify: ISO-8601 string, or null for an invalid date.
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'null' : JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => serializeCanonical(isJsonValue(v) ? v : null)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => isJsonValue(obj[k]))
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${serializeCanonical(obj[k])}`).join(',')}}`;
  }
  if (typeof value === 'number') {
    // JSON.stringify renders NaN/±Infinity as null; mirror that so the
    // canonical form stays valid JSON.
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  return JSON.stringify(value);
}

/** True for values JSON.stringify would keep (undefined/functions/symbols are dropped). */
function isJsonValue(value: unknown): boolean {
  return value !== undefined && typeof value !== 'function' && typeof value !== 'symbol';
}

// ── HMAC-SHA256 signing & verification ───────────────────────────────────────

/**
 * Computes an HMAC-SHA256 signature over a canonical JSON body.
 *
 * The returned header format is: `t={unix_seconds},s={hex_hmac}`
 * Merchants should reject signatures older than 5 minutes to prevent replay.
 *
 * Sign the canonical serialization of the payload (see `canonicalize`) — the
 * exact bytes that will be POSTed.  The worker does this automatically before
 * delivery.  Signing and verification both use the canonical form, so the
 * signature survives reserialization.  Use `verifySignature` on the receiving
 * side.
 *
 * @param body   The canonical JSON string that will be POSTed.
 * @param secret The per-subscription signing secret.
 * @returns      The value for the X-BettaPay-Signature header.
 */
export function signPayload(body: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},s=${hmac}`;
}

/** Options accepted by verifySignature. */
export interface VerifySignatureOptions {
  /**
   * Reject signatures whose embedded timestamp is more than this many seconds
   * away from now — in either direction, so far-future timestamps can't be
   * used to outlive the replay window (#1093).  Recommended: 300 (5 minutes).
   */
  maxAgeSeconds?: number;
  /** Current unix time in seconds — injectable for deterministic tests. */
  now?: number;
}

/**
 * Verifies an X-BettaPay-Signature header against a payload body.
 *
 * The body must be the canonical serialization that was signed: pass the raw
 * body bytes exactly as received (the worker POSTs the canonical form), or —
 * if the payload was reserialized in transit (logging, storing, resending) —
 * canonicalize it first: `canonicalize(JSON.parse(rawBody))`.  Because signing
 * and verification agree on the canonical form, the signature survives
 * canonical re-serialization.
 *
 * @param body      The (canonical) JSON body that was signed.
 * @param secret    The per-subscription signing secret.
 * @param signature The value of the X-BettaPay-Signature header.
 * @param opts      Optional replay-window enforcement.
 * @returns true if the signature matches (constant-time comparison).
 */
export function verifySignature(
  body: string,
  secret: string,
  signature: string,
  opts: VerifySignatureOptions = {},
): boolean {
  const match = /^t=(\d+),s=([0-9a-f]{64})$/.exec(signature);
  if (!match) return false;

  const timestamp = Number(match[1]);
  const providedHmac = match[2];

  if (opts.maxAgeSeconds !== undefined) {
    const now = opts.now ?? Math.floor(Date.now() / 1000);
    if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > opts.maxAgeSeconds) return false;
  }

  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const providedBuf = Buffer.from(providedHmac, 'hex');
  return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
}

// ── Factory: Queue ────────────────────────────────────────────────────────────

/**
 * Creates a BullMQ Queue pre-configured for webhook delivery.
 *
 * @param name       Queue name.  Use the same name as the matching worker.
 * @param connection BullMQ ConnectionOptions (host/port or ioredis instance).
 * @param opts       Optional overrides for job defaults.
 */
export function createWebhookQueue(
  name: string,
  connection: ConnectionOptions,
  opts: WebhookQueueOptions = {},
): Queue<WebhookJobData> {
  const {
    attempts = WEBHOOK_DEFAULTS.attempts,
    backoffDelay = WEBHOOK_DEFAULTS.backoffDelay,
    removeOnCompleteCount = WEBHOOK_DEFAULTS.removeOnCompleteCount,
    removeOnFail: removeOnFailOpt,
    queueOptions = {},
  } = opts;

  const removeOnFailCount = removeOnFailOpt ?? WEBHOOK_DEFAULTS.removeOnFailCount;
  const removeOnFailVal = removeOnFailOpt === false ? false : (typeof removeOnFailCount === 'number' ? removeOnFailCount : WEBHOOK_DEFAULTS.removeOnFailCount);

  return new Queue(name, {
    connection,
    defaultJobOptions: {
      attempts,
      backoff: { type: 'exponential', delay: backoffDelay },
      removeOnComplete: { count: removeOnCompleteCount },
      removeOnFail: removeOnFailVal,
    },
    ...queueOptions,
  }) as unknown as Queue<WebhookJobData>;
}

// ── Factory: Worker ───────────────────────────────────────────────────────────

/**
 * True for redirect responses.  With `redirect: 'manual'` Node's fetch
 * surfaces the raw 3xx, while spec-compliant browser-style implementations
 * return an opaque `opaqueredirect` response with status 0.
 */
function isRedirect(response: Response): boolean {
  return (response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect';
}

/** Best-effort release of the in-flight lock; it expires on its own if this fails. */
async function releaseInflightLock(redis: DedupRedis, key: string, logger?: WebhookLogger): Promise<void> {
  try {
    await redis.del(key);
  } catch (err) {
    logger?.warn(
      { key, err: err instanceof Error ? err.message : String(err) },
      '[webhook-delivery] Failed to release in-flight lock — it will expire via TTL',
    );
  }
}

/**
 * Issue #1261: re-validates the target's resolved IP address immediately
 * before each delivery attempt connects, not just once at webhook
 * registration time (`validateWebhookTestTarget`, #900).
 *
 * A URL can pass registration-time validation when its hostname resolves
 * to a public IP, then have its DNS record repointed at a private/
 * loopback/metadata address before a later delivery attempt (the first
 * attempt, or any BullMQ retry, which can run minutes to hours later) —
 * classic TOCTOU DNS rebinding. Re-resolving and re-checking right before
 * the HTTP call shrinks that window from "the whole registration-to-
 * delivery lifetime" to "the gap between this check and `fetchImpl`'s own
 * connect", which is as close to true IP pinning as is achievable without
 * replacing the Fetch API this module (and its existing tests) is built
 * around with a lower-level HTTP client that exposes a `lookup` override.
 *
 * Fails closed: any resolution failure, or any resolved address being
 * private/restricted, throws — caught by the same retry logic already
 * wrapping the delivery attempt below.
 */
async function assertDeliveryTargetIsSafe(
  urlString: string,
  dnsResolve: (hostname: string) => Promise<{ address: string }[]>,
): Promise<void> {
  const url = new URL(urlString);
  const hostname = stripIpv6Brackets(url.hostname);

  if (net.isIP(hostname)) {
    if (isPrivateOrRestrictedIp(hostname)) {
      throw new Error(
        `[webhook-delivery] Refusing delivery to private/restricted IP literal: ${hostname}`,
      );
    }
    return;
  }

  const records = await dnsResolve(hostname);
  for (const { address } of records) {
    if (isPrivateOrRestrictedIp(address)) {
      throw new Error(
        `[webhook-delivery] Refusing delivery: ${hostname} resolved to private/restricted IP ${address} (possible DNS rebinding)`,
      );
    }
  }
}

/**
 * Creates a BullMQ Worker that processes webhook delivery jobs.
 *
 * Each job attempt POSTs `event` as JSON to `url` with a bounded timeout.
 * On non-2xx response the job throws so BullMQ applies the configured
 * exponential back-off — no in-process sleep loop required.
 *
 * @param queueName  Must match the queue name used with createWebhookQueue.
 * @param connection BullMQ ConnectionOptions.
 * @param opts       Optional overrides for concurrency, timeout, logger, fetch.
 */
export function createWebhookWorker(
  queueName: string,
  connection: ConnectionOptions,
  opts: WebhookWorkerOptions = {},
): Worker<WebhookJobData> {
  const {
    timeoutMs = WEBHOOK_DEFAULTS.timeoutMs,
    concurrency = resolveWebhookConcurrency(), // Env-driven default (#516)
    logger,
    fetchImpl = fetch,
    dnsResolve = (hostname: string) => dns.promises.lookup(hostname, { all: true }),
    workerOptions = {},
  } = opts;

  const { redis: redisClient } = opts;

  const worker = new Worker<WebhookJobData>(
    queueName,
    async (job) => {
      const { url, event, signingSecret, eventId, version = '1.0', headers: customHeaders } = job.data;
      const attempt = job.attemptsMade + 1; // attemptsMade is 0-indexed

      // ── Deduplication check ─────────────────────────────────────────────
      // The `webhook_sent` marker is only written once the merchant endpoint
      // has acknowledged the delivery with a 2xx (#1092).  Writing it before
      // the HTTP call left a false "sent" state behind whenever the request
      // failed, so every BullMQ retry was silently skipped as a duplicate.
      //
      // Concurrent duplicates are still prevented by a short-lived in-flight
      // lock taken *before* reading the sent marker: whichever worker holds the
      // lock either finishes (and marks sent before releasing) or fails (and
      // releases without marking), so a second worker can never slip in
      // between the delivery and the marker write.
      const dedupKeys = redisClient && eventId
        ? { sent: `webhook_sent:${eventId}`, inflight: `webhook_inflight:${eventId}` }
        : null;

      if (redisClient && dedupKeys) {
        try {
          // Lock TTL outlives one attempt so a crashed worker can't wedge the event.
          const locked = await redisClient.set(dedupKeys.inflight, '1', 'PX', String(timeoutMs + 1_000), 'NX');
          if (locked === null) {
            logger?.warn(
              { url, jobId: job.id, eventId, traceId: job.data.traceId },
              '[webhook-delivery] Duplicate webhook detected (delivery in flight) — skipping delivery',
            );
            return;
          }
          if ((await redisClient.get(dedupKeys.sent)) !== null) {
            await releaseInflightLock(redisClient, dedupKeys.inflight, logger);
            logger?.warn(
              { url, jobId: job.id, eventId, traceId: job.data.traceId },
              '[webhook-delivery] Duplicate webhook detected (already sent) — skipping delivery',
            );
            return;
          }
        } catch (err) {
          logger?.error(
            { url, jobId: job.id, eventId, traceId: job.data.traceId, err: err instanceof Error ? err.message : String(err) },
            '[webhook-delivery] Redis dedup check failed — failing closed with backoff to prevent duplicate delivery',
          );
          throw new Error(
            `[webhook-delivery] Redis dedup check failed for event ${eventId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      logger?.info({ url, jobId: job.id, attempt, eventId, traceId: job.data.traceId }, '[webhook-delivery] Delivering webhook');

      const body = canonicalize({ version, event });
      const headers: Record<string, string> = {};

      // Custom headers first — merchant-configured idempotency/auth headers
      // are preserved on every attempt because they live on job.data, which
      // BullMQ persists across retries.  Reserved names are dropped here so
      // they can't shadow the Content-Type / signature headers set below.
      for (const [key, value] of Object.entries(customHeaders ?? {})) {
        if (isReservedHeaderName(key)) continue;
        headers[key] = value;
      }

      headers['Content-Type'] = 'application/json';

      if (signingSecret) {
        headers['X-BettaPay-Signature'] = signPayload(body, signingSecret);
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const start = performance.now();
      let observed = false;

      try {
        // #1261: re-check the resolved IP immediately before connecting —
        // see assertDeliveryTargetIsSafe's own doc comment for why this is
        // "as close to IP pinning as achievable here" rather than a literal
        // pin.
        await assertDeliveryTargetIsSafe(url, dnsResolve);

        const response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
          // Never follow redirects: a merchant URL that passed SSRF validation
          // could otherwise 3xx the worker onto an internal endpoint (#1092).
          redirect: 'manual',
        });

        const durationSeconds = (performance.now() - start) / 1000;

        if (isRedirect(response)) {
          webhookDeliveryDurationSeconds.observe(
            { status: 'failed', attempt: String(attempt) },
            durationSeconds,
          );
          observed = true;
          throw new Error(
            `[webhook-delivery] Redirect (HTTP ${response.status}) from ${url} refused — job ${job.id} attempt ${attempt}`,
          );
        }

        if (!response.ok) {
          webhookDeliveryDurationSeconds.observe(
            { status: 'failed', attempt: String(attempt) },
            durationSeconds,
          );
          observed = true;
          // Throw so BullMQ marks this attempt failed and schedules a retry.
          throw new Error(
            `[webhook-delivery] HTTP ${response.status} from ${url} — job ${job.id} attempt ${attempt}`,
          );
        }

        webhookDeliveryDurationSeconds.observe(
          { status: 'success', attempt: String(attempt) },
          durationSeconds,
        );
        observed = true;

        logger?.info({ url, jobId: job.id, attempt, status: response.status, eventId, traceId: job.data.traceId }, '[webhook-delivery] Webhook delivered');

        if (redisClient && dedupKeys) {
          try {
            await redisClient.set(dedupKeys.sent, '1', 'PX', String(WEBHOOK_DEFAULTS.sentTtlMs), 'NX');
          } catch (err) {
            // The merchant already has the webhook — throwing here would make
            // BullMQ redeliver it, so log and accept the success.
            logger?.error(
              { url, jobId: job.id, eventId, traceId: job.data.traceId, err: err instanceof Error ? err.message : String(err) },
              '[webhook-delivery] Delivered but failed to record webhook_sent marker',
            );
          }
        }
      } catch (err) {
        if (!observed) {
          const durationSeconds = (performance.now() - start) / 1000;
          webhookDeliveryDurationSeconds.observe(
            { status: 'failed', attempt: String(attempt) },
            durationSeconds,
          );
        }
        logger?.warn(
          { url, jobId: job.id, attempt, eventId, traceId: job.data.traceId, err: err instanceof Error ? err.message : String(err) },
          '[webhook-delivery] Delivery attempt failed — BullMQ will retry',
        );
        // Re-throw so BullMQ applies back-off and retry logic.
        throw err;
      } finally {
        // Ensure timer and abort signal are always cleaned up (#517)
        clearTimeout(timeoutId);
        // Abort if still pending (e.g., on error path before response completes)
        if (!controller.signal.aborted) {
          controller.abort();
        }
        if (redisClient && dedupKeys) {
          await releaseInflightLock(redisClient, dedupKeys.inflight, logger);
        }
      }
    },
    {
      connection,
      concurrency,
      ...workerOptions,
    },
  );

  if (opts.deadLetterQueue) {
    const dlq = opts.deadLetterQueue;
    worker.on('failed', async (job: any, err: any) => {
      if (job && job.attemptsMade >= (job.opts?.attempts ?? WEBHOOK_DEFAULTS.attempts)) {
        try {
          const { signingSecret: _redacted, ...safeJobData } = job.data ?? {};
          await dlq.add('dead-letter', safeJobData);
          logger?.info(
            { jobId: job.id, eventId: job.data.eventId },
            '[webhook-delivery] Archived permanently failed job to dead-letter queue',
          );
        } catch (dlqErr) {
          logger?.error(
            { jobId: job.id, err: dlqErr instanceof Error ? dlqErr.message : String(dlqErr) },
            '[webhook-delivery] Failed to archive job to dead-letter queue',
          );
        }
      }
    });
  }

  return worker;
}
