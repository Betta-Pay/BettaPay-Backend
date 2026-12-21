/**
 * Indexer Service — BettaPay Backend
 *
 * Listens to Soroban contract event streams and indexes payment/settlement events.
 * Supports monitoring multiple contracts via CONTRACT_IDS (comma-separated env var).
 *
 * Endpoints:
 *   GET  /api/events              — list indexed events (paginated, from DB)
 *   POST /api/events/replay       — re-index events for a historical ledger range
 *   POST /api/webhooks            — register a webhook URL subscription
 *   GET  /api/webhooks            — list all webhook subscriptions
 *   DELETE /api/webhooks/:id      — unsubscribe a webhook
 *   GET  /api/health              — dependency and upstream health probe
 */

import Fastify from "fastify";
import cors from "@fastify/cors";
import crypto from "crypto";
import { Queue, Worker, QueueEvents } from "bullmq";
import {
  createWebhookQueue,
  createWebhookWorker,
  type WebhookJobData,
} from "@bettapay/webhook-delivery";
import { closeWorkerWithTimeout, trackActiveJob } from "@bettapay/worker-shutdown";
import { PrismaClient, WebhookSubscription, Prisma } from "@prisma/client";
import { rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import {
  encryptField,
  decryptField,
  validateEnvOrExit,
  registerErrorHandler,
  registerRequestId,
  registerServiceAuth,
  auditRouteAuthPolicy,
  PaginationQuery,
  EventListQuery,
  DateRangeQuery,
  EVENT_TYPES,
  WebhookUrlSchema,
  WebhookHeadersSchema,
  StellarAddressSchema,
  buildPrismaConnectionUrl,
  connectWithRetry,
  createLoggerOptions,
  getPrismaLogLevels,
  setupPrismaQueryLogging,
  registerTracing,
  genReqId,
  buildIndexerHealthResponse,
  readServiceVersion,
  createAuditLogger,
  createRedisClient,
  waitForRedis,
  runStartupChecks,
  startRedisMemoryMonitor,
  startMetricsServer,
  startPrismaPoolMetricsCollector,
  CleanupQuery,
  paymentInitiatedEvent,
  paymentCompletedEvent,
  settlementTriggeredEvent,
  fxExecutedEvent,
  billPaidEvent,
  anchorSettledEvent,
  isFeatureEnabled,
  logFeatureFlags,
  installCrashHandlers,
  createErrorResponse,
  ErrorCodes,
  validateWebhookTestTarget,
} from "@bettapay/validation";
import { buildPaginationMeta } from "@bettapay/shared-types";
import type { EventType, CleanupDryRunResult } from "@bettapay/validation";
import * as promClient from "prom-client";

export const env = validateEnvOrExit(process.env, undefined, "indexer");
const PORT = Number(process.env.PORT ?? "3003");
const startTime = Date.now();
const SERVICE_VERSION = readServiceVersion(import.meta.url);

import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";

const fastifyInstance = Fastify({
  logger: createLoggerOptions({ level: env.LOG_LEVEL }),
  // Explicit 1MB cap. Fastify's default is 1MB but the implicit value is not
  // visible at the call site; stated explicitly so the limit is auditable and
  // matches the other services.
  bodyLimit: 1_048_576,
});
export const fastify = fastifyInstance;
installCrashHandlers(fastify.log);
registerRequestId(fastify);
const pool = new pg.Pool({
  connectionString: buildPrismaConnectionUrl(
    env.DATABASE_URL,
    env.DATABASE_POOL_SIZE,
    env.DATABASE_POOL_TIMEOUT,
  ),
  max: env.DATABASE_POOL_SIZE,
  connectionTimeoutMillis: env.DATABASE_POOL_TIMEOUT * 1000,
});
const prismaAdapter = new PrismaPg(pool);
export const prisma = new PrismaClient({
  adapter: prismaAdapter,
  log: getPrismaLogLevels(),
});
startPrismaPoolMetricsCollector(
  pool,
  promClient.register,
  10000,
  fastify.log,
  promClient,
);
setupPrismaQueryLogging(prisma, fastify.log);
const logAuditEvent = createAuditLogger(
  prisma as unknown as Parameters<typeof createAuditLogger>[0],
  fastify.log,
);

fastify.register(cors, { origin: env.ALLOWED_ORIGINS });
fastify.register(helmet, { contentSecurityPolicy: false });
fastify.register(rateLimit, {
  max: 500,
  timeWindow: "1 minute",
  addHeaders: {
    "x-ratelimit-limit": true,
    "x-ratelimit-remaining": true,
    "x-ratelimit-reset": true,
    "retry-after": true,
  },
});
registerErrorHandler(fastify);
// Distributed tracing: log + propagate x-request-id / x-trace-id (#118).
registerTracing(fastify);
// Inter-service auth: internal endpoints require a valid x-service-token (#117).
registerServiceAuth(fastify, env.INTER_SERVICE_SECRET);

// Served on its own port (see startMetricsServer below), not on the
// application port — keeps the scrape endpoint unauthenticated without
// exposing it alongside application traffic.
promClient.collectDefaultMetrics();

const pollDurationHistogram = new promClient.Histogram({
  name: "indexer_poll_duration_seconds",
  help: "Duration of poll cycles",
  buckets: [0.1, 0.5, 1, 2, 5, 10, 30],
});

const eventsFetchedCounter = new promClient.Counter({
  name: "indexer_events_fetched_total",
  help: "Total events fetched per contract",
  labelNames: ["contractId"] as const,
});

const indexerValidationErrorsTotal = new promClient.Counter({
  name: "indexer_validation_errors_total",
  help: "Total events that failed schema validation and were dead-lettered",
  labelNames: ["contractId", "type"] as const,
});

const pollCyclesCounter = new promClient.Counter({
  name: "indexer_poll_cycles_total",
  help: "Total poll cycles by status",
  labelNames: ["status"] as const,
});

// #1248: declared alongside this file's other counters — used by
// `preparePolledEvent` (see its own doc comment) but was previously never
// declared anywhere, a necessary prerequisite fix for the brace-nesting
// bug this issue also required correcting (see #1238, not claimed here).
const indexerValidationErrorsTotal = new promClient.Counter({
  name: "indexer_validation_errors_total",
  help: "Total events that failed schema validation, by contract and type",
  labelNames: ["contractId", "type"] as const,
});

const metricsServer = startMetricsServer({
  appPort: PORT,
  metricsPort: env.METRICS_PORT,
  contentType: promClient.register.contentType,
  getMetrics: () => promClient.register.metrics(),
  log: fastify.log,
  scrapeToken: env.METRICS_SCRAPE_TOKEN,
});

let latestLedgerCursor: number | undefined = undefined;
let latestLedgerSequence: number | undefined = undefined;
const BASE_BACKOFF = 1000;
const MAX_BACKOFF = env.MAX_BACKOFF_INTERVAL_MS;
let currentBackoff: number = BASE_BACKOFF;

// Per-ledger timeout retry state (#565)
let consecutiveSkips = 0;
const MAX_CONSECUTIVE_SKIPS = 5;

// ── Shared Redis client ──────────────────────────────────────────────────────
const redisHealthState: import("@bettapay/validation").RedisHealthState = {
  connected: false,
  errors: 0,
  reconnects: 0,
};

/** @internal exported for testing */
export const sharedRedis = createRedisClient(env.REDIS_URL, fastify.log, {
  shared: true,
  healthState: redisHealthState,
});
fastify.addHook("onClose", async () => {
  await sharedRedis.quit().catch(() => {});
});

const indexerPollBackoffGauge = new promClient.Gauge({
  name: "indexer_poll_backoff_ms",
  help: "Current indexer polling backoff interval in milliseconds",
});
indexerPollBackoffGauge.set(currentBackoff);

// Issue #345 — Indexer lag metrics
const indexerLagGauge = new promClient.Gauge({
  name: "indexer_lag_ledgers",
  help: "Number of ledgers the indexer is behind the network tip",
  labelNames: ["contractId"] as const,
});

const indexerLastIndexedLedgerGauge = new promClient.Gauge({
  name: "indexer_last_indexed_ledger",
  help: "Last ledger sequence number indexed by the indexer",
});

const indexerNetworkTipLedgerGauge = new promClient.Gauge({
  name: "indexer_network_tip_ledger",
  help: "Current network tip ledger sequence number",
});

// Per-ledger timeout metrics (#565)
const indexerLedgerTimeoutsCounter = new promClient.Counter({
  name: "indexer_ledger_timeouts_total",
  help: "Total number of per-ledger timeouts (stuck ledgers skipped)",
});

const indexerLedgerSkipsCounter = new promClient.Counter({
  name: "indexer_ledger_skips_total",
  help: "Total number of ledger retries/skips due to stuck ledgers",
});

// Issue #892 — dedup-ratio counter: tracks how many events were dropped as
// duplicates so operators can derive the ratio against eventsFetchedCounter.
const indexerDedupEventsTotal = new promClient.Counter({
  name: "indexer_dedup_events_total",
  help: "Total number of on-chain events dropped as duplicates (Prisma P2002 / skipDuplicates)",
});

/** @internal exported for testing only */
export function parseRetryAfterMs(
  err: unknown,
  nowMs: number = Date.now(),
): number | null {
  const status = (err as any)?.response?.status ?? (err as any)?.status;
  if (status !== 429) return null;

  const retryHeader =
    (err as any)?.response?.headers?.["retry-after"] ??
    (err as any)?.response?.headers?.["Retry-After"] ??
    (err as any)?.response?.headers?.get?.("retry-after");
  if (retryHeader === undefined || retryHeader === null) return null;

  const raw = String(retryHeader).trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const retrySeconds = Number(raw);
    if (!Number.isFinite(retrySeconds) || retrySeconds <= 0) return null;
    return retrySeconds * 1000;
  }

  const retryDateMs = Date.parse(raw);
  if (!Number.isFinite(retryDateMs)) return null;
  const delayMs = retryDateMs - nowMs;
  return delayMs > 0 ? delayMs : null;
}

export function getCurrentBackoffMs(): number {
  return currentBackoff;
}

export function calculateBackoffAfterSuccess(): number {
  currentBackoff = Math.max(BASE_BACKOFF, Math.floor(currentBackoff / 2));
  indexerPollBackoffGauge.set(currentBackoff);
  return currentBackoff;
}

export function calculateBackoffAfter429(err: unknown): number {
  const retryAfterMs = parseRetryAfterMs(err);
  if (retryAfterMs !== null) {
    currentBackoff = Math.min(retryAfterMs, MAX_BACKOFF);
  } else {
    currentBackoff = Math.min(currentBackoff * 2, MAX_BACKOFF);
  }
  indexerPollBackoffGauge.set(currentBackoff);
  return currentBackoff;
}

export function calculateBackoffAfterError(err: unknown): number {
  if ((err as any)?.response?.status === 429 || (err as any)?.status === 429) {
    return calculateBackoffAfter429(err);
  }
  currentBackoff = Math.min(currentBackoff * 2, MAX_BACKOFF);
  indexerPollBackoffGauge.set(currentBackoff);
  return currentBackoff;
}

// ── Webhook delivery queue & worker (shared @bettapay/webhook-delivery) ───────
// (Resolved previous merge conflict markers here)
//
// Queue name kept as 'indexer-webhooks' so any jobs already in Redis from the
// previous inline implementation are picked up without data loss (migration
// safety — see shared/webhook-delivery/index.ts for details).
export const webhookQueue = createWebhookQueue("indexer-webhooks", sharedRedis);

// ── Dead-letter queue (DLQ) for webhooks that exhaust all retries (#354) ─────
// The queue relies on the unconditionally initialized canonical sharedRedis client
const DLQ_QUEUE_NAME = "indexer-webhooks-dlq";
export const dlqQueue = new Queue(DLQ_QUEUE_NAME, {
  connection: sharedRedis,
  defaultJobOptions: {
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 1000 },
  },
});

/**
 * Builds the dead-letter payload for a permanently failed webhook delivery job,
 * stripping plaintext `signingSecret` before persisting (#1064).
 *
 * @internal exported for testing
 */
export function buildDeadLetterPayload(
  job: {
    id?: string;
    attemptsMade: number;
    data?: WebhookJobData | Record<string, unknown>;
  },
  err: unknown,
): Record<string, unknown> {
  const { signingSecret: _redacted, ...safeJobData } = (job.data ??
    {}) as Record<string, unknown>;
  return {
    ...safeJobData,
    failedAt: new Date().toISOString(),
    error:
      err instanceof Error
        ? err.message
        : (err as { message?: string } | null | undefined)?.message ??
          String(err),
    attempts: job.attemptsMade,
    originalJobId: job.id,
  };
}

// Ensure only one webhook worker is created to prevent duplicate deliveries.
// #1241: `redis` enables the shared package's own in-flight/sent dedup
// (webhook_inflight:{eventId} / webhook_sent:{eventId}), matching
// settlement-engine's identical call; `deadLetterQueue` hands permanently
// failed jobs to the shared "failed" handler instead of the indexer
// re-implementing the same archive-with-secret-stripped logic itself.
export const webhookWorker = createWebhookWorker("indexer-webhooks", sharedRedis, {
  logger: {
    info: (obj, msg) => fastify.log.info(obj, msg),
    warn: (obj, msg) => fastify.log.warn(obj, msg),
    error: (obj, msg) => fastify.log.error(obj, msg),
  },
  redis: sharedRedis,
  deadLetterQueue: dlqQueue,
});
const getActiveWebhookJob = trackActiveJob(webhookWorker);

// #386 — exponential backoff retry strategy
const redisHealth = createRedisClient(env.REDIS_URL, fastify.log);
redisHealth.on("error", (err) =>
  fastify.log.warn({ err: err.message }, "[Indexer] Redis health client error"),
);
fastify.addHook("onClose", async () => {
  await redisHealth.quit().catch(() => {});
});

webhookWorker.on("error", (err) => {
  fastify.log.error({ err: err.message }, "[Indexer] Webhook worker error");
});
webhookQueue.on("error", (err) => {
  fastify.log.error({ err: err.message }, "[Indexer] Webhook queue error");
});

// #1059 — shared QueueEvents for POST /api/webhooks/:id/test completion
// notifications. It used to be constructed per request, which opened (and, on
// close, tore down) a fresh Redis connection for every test delivery; the
// module-scope instance is created once and closed during shutdown.
export const webhookQueueEvents = new QueueEvents("indexer-webhooks", {
  connection: sharedRedis,
});
webhookQueueEvents.on("error", (err) => {
  fastify.log.error({ err: err.message }, "[Indexer] Webhook QueueEvents error");
});

// ── Replay queue & worker ─────────────────────────────────────────────────────

export const replayQueue = new Queue("indexer-replays", {
  connection: sharedRedis,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 50 },
  },
});

const PROGRESS_KEY_PREFIX = "replay:progress:";

async function updateReplayProgress(
  jobId: string,
  data: {
    totalLedgers: number;
    processedLedgers: number;
    status: "running" | "completed" | "failed";
    error?: string;
  },
): Promise<void> {
  try {
    await sharedRedis.set(
      `${PROGRESS_KEY_PREFIX}${jobId}`,
      JSON.stringify(data),
      "EX",
      86400,
    );
  } catch {
    // Non-fatal: progress is best-effort
  }
}

export interface ReplayJobData {
  fromLedger: number;
  toLedger: number;
  contractId?: string;
  force?: boolean;
}

export interface ReplayJobDeps {
  rpcServer?: Pick<typeof server, "getEvents">;
  chunkSize?: number;
  redis?: PollLeaderLockClient;
}

/**
 * Distributed lock so at most one replica runs a replay job at a time
 * (#1249) — BullMQ's own per-job lock only renews while the worker process
 * that claimed the job stays alive; a long replay can outlive it and get
 * re-picked-up as "stalled" by another replica while the first is still
 * running, double-processing the same ledger range.
 */
const REPLAY_LEADER_LOCK_KEY = "lock:indexer:replay-job";
const REPLAY_LEADER_LOCK_TTL_MS = 60_000;

/** @internal exported for testing only */
export async function runReplayJob(
  jobId: string,
  data: ReplayJobData,
  deps: ReplayJobDeps = {},
): Promise<void> {
  const { fromLedger, toLedger, contractId, force } = data;
  const rpcServer = deps.rpcServer ?? server;
  const chunkSize = deps.chunkSize ?? REPLAY_CHUNK_SIZE;
  const totalLedgers = toLedger - fromLedger + 1;
  const redisClient = deps.redis ?? sharedRedis;

  const lockToken = crypto.randomUUID();
  const lockRes = await redisClient.set(
    REPLAY_LEADER_LOCK_KEY,
    lockToken,
    "PX",
    REPLAY_LEADER_LOCK_TTL_MS,
    "NX",
  );
  if (lockRes !== "OK") {
    fastify.log.warn(
      { jobId },
      "[Indexer] Replay leader lock held by another replica — skipping",
    );
    await updateReplayProgress(jobId, {
      totalLedgers,
      processedLedgers: 0,
      status: "failed",
      error: "Another replica is already running a replay job",
    });
    return;
  }

  await updateReplayProgress(jobId, {
    totalLedgers,
    processedLedgers: 0,
    status: "running",
  });

  let processedCount = 0;

  try {
    // If contractId is specified, only replay that contract; otherwise replay all
    const contractsToReplay = contractId ? [contractId] : CONTRACT_IDS;

    for (const targetContractId of contractsToReplay) {
      let ledgerCursor = fromLedger;
      let rpcCursor: string | undefined;

      // If force=true, delete existing events in the range for this contract
      if (force) {
        await prisma.indexedEvent.deleteMany({
          where: {
            contractId: targetContractId,
            ledger: {
              gte: fromLedger,
              lte: toLedger,
            },
          },
        });
        fastify.log.info(
          { contractId: targetContractId, fromLedger, toLedger },
          "[Indexer] Deleted existing events for forced replay",
        );
      }

      const processedLedgerSet = new Set<number>();
      let currentLedger = -1;

      while (rpcCursor !== undefined || ledgerCursor <= toLedger) {
        const filters = [
          {
            type: "contract" as const,
            contractIds: [targetContractId],
            topics: [],
          },
        ];
        // Use RPC cursor pagination within a chunk before advancing startLedger
        // so high-volume ledgers exceeding REPLAY_CHUNK_SIZE are not split and skipped (#1054).
        const response = await rpcServer.getEvents(
          rpcCursor !== undefined
            ? {
                cursor: rpcCursor,
                filters,
                limit: chunkSize,
              }
            : {
                startLedger: ledgerCursor,
                filters,
                limit: chunkSize,
              },
        );

        if (!response.events || response.events.length === 0) break;

        const stellarIds = response.events
          .map((evt) => (typeof evt.id === "string" ? evt.id : null))
          .filter((id): id is string => id !== null);

        // When force=false, check for existing events to skip
        const existingStellarIds = force
          ? new Set<string>()
          : new Set<string>(
              stellarIds.length > 0
                ? (
                    await prisma.indexedEvent.findMany({
                      where: { stellarId: { in: stellarIds } },
                      select: { stellarId: true },
                    })
                  )
                    .map((e) => e.stellarId)
                    .filter((id): id is string => id !== null)
                : [],
            );

        let reachedPastToLedger = false;

        for (const evt of response.events) {
          if (evt.ledger > toLedger) {
            reachedPastToLedger = true;
            continue;
          }

          if (currentLedger !== -1 && currentLedger !== evt.ledger) {
            processedLedgerSet.add(currentLedger);
          }
          currentLedger = evt.ledger;

          if (processedLedgerSet.has(evt.ledger)) {
            fastify.log.warn(
              { ledger: evt.ledger },
              "[Indexer] Skipping out-of-order or duplicate ledger",
            );
            continue;
          }

          // #1250: raw ScVal topics decoded the same way preparePolledEvent
          // decodes them for the live poll path -- the prior `evt.topic.map(String)`
          // produced '[object Object]' for each topic instead of its decoded
          // string value.
          const topics = decodeEventTopics(evt.topic);
          const rawValue = evt.value.toXDR("base64");
          const decodedPayload = decodeScVal(evt.value, topics[0]) ?? null;
          const resolvedContractId = evt.contractId
            ? evt.contractId.toString()
            : targetContractId;
          const contractName = getContractName(resolvedContractId);
          const stellarId = typeof evt.id === "string" ? evt.id : null;
          const validationError = validatePayload(topics[0], decodedPayload);

          // Skip if already indexed (when force=false)
          if (!force) {
            if (stellarId) {
              if (existingStellarIds.has(stellarId)) continue;
            } else {
              const existing = await prisma.indexedEvent.findFirst({
                where: {
                  ledger: evt.ledger,
                  contractId: resolvedContractId,
                  rawValue,
                },
              });
              if (existing) continue;
            }
          }

          try {
            await prisma.indexedEvent.create({
              data: {
                id: "evt_" + crypto.randomUUID().replace(/-/g, ""),
                stellarId,
                contractId: resolvedContractId,
                contractName,
                topics,
                type: topics[0],
                rawValue,
                decodedPayload:
                  decodedPayload !== null
                    ? (decodedPayload as any)
                    : undefined,
                validationError: validationError ?? undefined,
                ledger: evt.ledger,
                indexedAt: new Date(),
              },
            });
          } catch (err: any) {
            if (err?.code === "P2002") {
              fastify.log.debug(
                {
                  stellarId,
                  contractId: resolvedContractId,
                  ledger: evt.ledger,
                },
                "[Indexer] Replay duplicate event — skipping (composite constraint)",
              );
              continue;
            }
            throw err;
          }

          processedCount = Math.max(
            processedCount,
            evt.ledger - fromLedger + 1,
          );
          await updateReplayProgress(jobId, {
            totalLedgers,
            processedLedgers: processedCount,
            status: "running",
          });
        }

        const lastEvt = response.events[response.events.length - 1];
        // #1249: a page shorter than `chunkSize` used to be treated as "the
        // whole replay for this contract is done," which silently skipped
        // every ledger after a sparse page that happened to land before
        // `toLedger`. Only events actually past `toLedger` (reachedPastToLedger)
        // end the replay outright; a short page just means nothing more is
        // available at the *current* query position, so we advance ledgerCursor
        // and keep querying — the same fallback already used when the RPC
        // gives no cursor to continue with.
        if (reachedPastToLedger) {
          break;
        }

        const nextRpcCursor =
          typeof (response as { cursor?: unknown }).cursor === "string" &&
          (response as { cursor?: string }).cursor!.length > 0
            ? (response as { cursor: string }).cursor
            : undefined;

        if (nextRpcCursor && nextRpcCursor !== rpcCursor) {
          // More data at this exact position — keep paginating via cursor so
          // a ledger with more events than `chunkSize` is never split and
          // skipped (#1054, #1249).
          rpcCursor = nextRpcCursor;
        } else {
          rpcCursor = undefined;
          const nextLedger = lastEvt.ledger + 1;
          if (nextLedger <= ledgerCursor || nextLedger > toLedger) {
            break;
          }
          ledgerCursor = nextLedger;
        }
      }
    }

    await updateReplayProgress(jobId, {
      totalLedgers,
      processedLedgers: processedCount,
      status: "completed",
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    fastify.log.error(
      { err: errMsg, jobId },
      "[Indexer] Replay job failed",
    );
    await updateReplayProgress(jobId, {
      totalLedgers,
      processedLedgers: processedCount,
      status: "failed",
      error: errMsg,
    });
    throw err;
  } finally {
    await redisClient
      .eval(RELEASE_POLL_LOCK_SCRIPT, 1, REPLAY_LEADER_LOCK_KEY, lockToken)
      .catch((releaseErr) => {
        fastify.log.warn(
          { err: releaseErr },
          "[Indexer] Failed to release replay leader lock",
        );
      });
  }
}

const replayWorker = new Worker(
  "indexer-replays",
  async (job) => {
    await runReplayJob(job.id!, job.data as ReplayJobData);
  },
  {
    connection: sharedRedis,
    concurrency: 1,
  },
);
const getActiveReplayJob = trackActiveJob(replayWorker);

replayWorker.on("error", (err) => {
  fastify.log.error({ err: err.message }, "[Indexer] Replay worker error");
});
replayQueue.on("error", (err) => {
  fastify.log.error({ err: err.message }, "[Indexer] Replay queue error");
});

// ── Multi-contract config ────────────────────────────────────────────────────

// validateEnv resolves CONTRACT_IDS as a string[] (falls back to SETTLEMENT_CONTRACT_ID
// when the env var is unset).
const CONTRACT_IDS: string[] = env.CONTRACT_IDS;

fastify.log.info(
  { contracts: CONTRACT_IDS },
  "[Indexer] Monitoring contract IDs",
);

const CONTRACT_NAMES: Record<string, string> = (() => {
  const raw = env.CONTRACT_NAMES ?? "";
  const map: Record<string, string> = {};
  raw.split(",").forEach((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) return;
    const id = trimmed.slice(0, eqIdx).trim();
    const name = trimmed.slice(eqIdx + 1).trim();
    if (id && name) map[id] = name;
  });
  return map;
})();

const MAX_REPLAY_LEDGER_RANGE = 1000;
const REPLAY_CHUNK_SIZE = 100;

function getContractName(contractId: string): string {
  return CONTRACT_NAMES[contractId] ?? "unknown";
}

// ── Stellar RPC client ────────────────────────────────────────────────────────
/** @internal exported for testing only */
export function createRpcServerOptions(nodeEnv: string | undefined): {
  allowHttp: boolean;
} {
  return { allowHttp: nodeEnv !== "production" };
}

const server = new rpc.Server(
  env.STELLAR_RPC_URL,
  createRpcServerOptions(env.NODE_ENV),
);

// ── XDR decoding ─────────────────────────────────────────────────────────────

function serializeNative(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Buffer || Buffer.isBuffer(value))
    return (value as Buffer).toString("hex");
  if (Array.isArray(value)) return value.map(serializeNative);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        serializeNative(v),
      ]),
    );
  }
  return value;
}

/** @internal exported for testing only */
export function decodeScVal(
  evtValue: xdr.ScVal,
  topicHint: string,
): unknown {
  try {
    const native = scValToNative(evtValue);
    return serializeNative(native);
  } catch (err) {
    fastify.log.warn(
      { topicHint, err: String(err) },
      "[Indexer] Failed to decode XDR — event skipped",
    );
    return undefined;
  }
}

/**
 * Decodes a single Soroban event topic (typically an `xdr.ScVal`) into a
 * string via `scValToNative`, falling back cleanly instead of producing
 * `"[object Object]"` (#1058).
 *
 * @internal exported for testing only
 */
export function decodeTopicScVal(topic: unknown): string {
  if (typeof topic === "string") return topic;
  if (
    typeof topic === "number" ||
    typeof topic === "boolean" ||
    typeof topic === "bigint"
  ) {
    return String(topic);
  }
  if (topic === null || topic === undefined) {
    return String(topic);
  }
  try {
    const native = scValToNative(topic as xdr.ScVal);
    if (typeof native === "string") return native;
    if (typeof native === "bigint") return native.toString();
    if (native instanceof Uint8Array || Buffer.isBuffer(native)) {
      return Buffer.from(native).toString("hex");
    }
    if (native !== null && typeof native === "object") {
      return JSON.stringify(serializeNative(native));
    }
    return String(native);
  } catch (err) {
    fastify.log.warn(
      { err: String(err) },
      "[Indexer] Failed to decode topic ScVal — falling back to raw representation",
    );
    if (typeof (topic as { toXDR?: unknown }).toXDR === "function") {
      try {
        return (topic as xdr.ScVal).toXDR("base64");
      } catch {
        // fall through to generic string fallback
      }
    }
    return String(topic);
  }
}

/**
 * Decodes an event's `topic` field (array of ScVals or single ScVal) into
 * human-readable string topics (#1058).
 *
 * @internal exported for testing only
 */
export function decodeEventTopics(rawTopic: unknown): string[] {
  return Array.isArray(rawTopic)
    ? rawTopic.map(decodeTopicScVal)
    : [decodeTopicScVal(rawTopic)];
}

// ── Event payload validation ──────────────────────────────────────────────────

/** @internal exported for testing only */
export const EVENT_SCHEMA_MAP: Record<string, z.ZodTypeAny> = {
  PaymentInitiated: paymentInitiatedEvent,
  PaymentCompleted: paymentCompletedEvent,
  SettlementTriggered: settlementTriggeredEvent,
  FXExecuted: fxExecutedEvent,
  BillPaid: billPaidEvent,
  AnchorSettled: anchorSettledEvent,
};

/** @internal exported for testing only */
export function validatePayload(type: string, payload: unknown): string | null {
  const schema = EVENT_SCHEMA_MAP[type];
  if (!schema) return null;
  const result = schema.safeParse(payload);
  if (!result.success) {
    const msg = result.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    fastify.log.warn(
      { type, validationError: msg },
      "[Indexer] Event payload validation failed",
    );
    return msg;
  }
  return null;
}

// ── Event persistence ─────────────────────────────────────────────────────────

export const cacheState: {
  subscriptions: { data: WebhookSubscription[]; cachedAt: number } | null;
} = { subscriptions: null };

const DEFAULT_WEBHOOK_DISPATCH_BATCH_SIZE = 100;
const DEFAULT_WEBHOOK_DISPATCH_MAX_PER_TICK = 1000;

export interface DispatchWebhookDependencies {
  store?: {
    findMany: (args: {
      where: { status: string };
      orderBy: { createdAt: "asc" };
      take: number;
    }) => Promise<any[]>;
    updateMany: (args: {
      where: { id: string; status: string };
      data: { status: string; processedAt?: Date | null };
    }) => Promise<{ count: number }>;
  };
  queue?: Pick<typeof webhookQueue, "add">;
  decrypt?: (val: string) => string;
  log?: Pick<typeof fastify.log, "warn">;
  batchSize?: number;
  maxPerTick?: number;
}

export async function dispatchPendingWebhookDeliveries(
  deps: DispatchWebhookDependencies = {},
): Promise<void> {
  const store = deps.store ?? (prisma as any).indexedEventWebhookDelivery;
  const queue = deps.queue ?? webhookQueue;
  const decrypt = deps.decrypt ?? decryptField;
  const log = deps.log ?? fastify.log;
  const batchSize = Math.max(1, deps.batchSize ?? DEFAULT_WEBHOOK_DISPATCH_BATCH_SIZE);
  const maxPerTick = Math.max(
    batchSize,
    deps.maxPerTick ?? DEFAULT_WEBHOOK_DISPATCH_MAX_PER_TICK,
  );

  let processedInTick = 0;

  while (processedInTick < maxPerTick) {
    const take = Math.min(batchSize, maxPerTick - processedInTick);
    let pending: any[];
    try {
      pending = await store.findMany({
        where: { status: "pending" },
        orderBy: { createdAt: "asc" },
        take,
      });
    } catch (err) {
      log.warn(
        { err: String(err) },
        "[Indexer] Unable to load pending webhook deliveries",
      );
      return;
    }

    if (pending.length === 0) {
      break;
    }

    processedInTick += pending.length;

    for (const delivery of pending) {
      let claimedCount = 0;
      try {
        const claimed = await store.updateMany({
          where: { id: delivery.id, status: "pending" },
          data: { status: "delivered", processedAt: new Date() },
        });
        claimedCount = claimed.count;
      } catch (err) {
        log.warn(
          { deliveryId: delivery.id, err: String(err) },
          "[Indexer] Failed to claim pending webhook delivery",
        );
        continue;
      }

      if (claimedCount === 0) {
        continue;
      }

      try {
        // Decrypt signingSecret on read (#617)
        const decryptedSecret = delivery.signingSecret
          ? decrypt(delivery.signingSecret)
          : undefined;
        await queue.add(
          "deliver",
          {
            url: delivery.url,
            event: delivery.event,
            version: "1.0",
            signingSecret: decryptedSecret,
            subscriptionId: delivery.subscriptionId,
            headers: delivery.headers ?? undefined,
            // #1261: without eventId, createWebhookWorker's in-flight/sent
            // dedup (webhook_inflight:{eventId}/webhook_sent:{eventId}) never
            // engages for this, the primary dispatch path for every normal
            // indexed-event-triggered delivery. `delivery.id` (this specific
            // (event, subscription) delivery row) is the correct granularity
            // -- the same key the BullMQ jobId below already uses, since one
            // underlying indexed event can fan out to multiple independent
            // subscriber deliveries that must not dedupe against each other.
            eventId: delivery.id,
          },
          { jobId: `indexed-event-delivery-${delivery.id}` },
        );
      } catch (err) {
        await store
          .updateMany({
            where: { id: delivery.id, status: "delivered" },
            data: { status: "pending", processedAt: null },
          })
          .catch(() => {});
        log.warn(
          { deliveryId: delivery.id, err: String(err) },
          "[Indexer] Webhook enqueue failed; delivery remains pending",
        );
      }
    }

    if (pending.length < take) {
      break;
    }
  }
}

export async function persistEvent(
  stellarId: string | null,
  topics: string[],
  type: string,
  contractId: string,
  contractName: string,
  rawValue: string,
  decodedPayload: unknown,
  ledger: number,
  validationError?: string | null,
): Promise<Record<string, unknown> | null> {
  const id = "evt_" + crypto.randomUUID().replace(/-/g, "");

  let record: Record<string, unknown>;
  try {
    record = (await prisma.indexedEvent.create({
      data: {
        id,
        stellarId,
        contractId,
        contractName,
        topics,
        type,
        rawValue,
        decodedPayload:
          decodedPayload !== null ? (decodedPayload as any) : undefined,
        validationError: validationError ?? undefined,
        ledger,
        indexedAt: new Date(),
      },
    })) as Record<string, unknown>;
  } catch (err: any) {
    if (err?.code === "P2002") {
      fastify.log.debug(
        { stellarId, contractId, ledger, type },
        "[Indexer] Duplicate event — skipping (composite constraint)",
      );
      indexerDedupEventsTotal.inc();
      return null;
    }
    throw err;
  }

  fastify.log.info(
    { id, type, contractName, ledger },
    "[Indexer] Event indexed",
  );

  const subs = await loadWebhookSubscriptions();
  if (subs.length)
    await (prisma as any).indexedEventWebhookDelivery.createMany({
      data: subs.map((sub) => ({
        id: `whd_${crypto.randomUUID().replace(/-/g, "")}`,
        indexedEventId: id,
        subscriptionId: sub.id,
        url: sub.url,
        event: record,
        // Encrypt signingSecret on write (#617)
        signingSecret: sub.signingSecret
          ? encryptField(sub.signingSecret)
          : undefined,
        headers: (sub.headers as Record<string, string> | null) ?? undefined,
      })),
      skipDuplicates: true,
    });

  // #712 — dispatch is no longer run per event. The poll loop runs a single
  // dispatch pass per cycle, after batching all of the cycle's writes.
  return record as Record<string, unknown>;
}

/**
 * Returns the webhook subscription list, reusing the 30-second in-memory cache
 * when it is warm (#511 renews the TTL on a hit when the flag is enabled).
 * Shared by the single-event and batched persist paths.
 */
async function loadWebhookSubscriptions(): Promise<WebhookSubscription[]> {
  const now = Date.now();
  if (
    cacheState.subscriptions &&
    now - cacheState.subscriptions.cachedAt < 30000
  ) {
    fastify.log.debug("[Indexer] Webhook subscriptions cache hit");
    // #511 — renew TTL on read for hot entries so frequently-used subscription
    // lists never expire under load. Gated behind a feature flag so the old
    // fixed-30 s behaviour can be restored without a code change.
    if (isFeatureEnabled('webhook_cache_ttl_refresh')) {
      cacheState.subscriptions.cachedAt = now;
    }
  } else {
    fastify.log.debug(
      "[Indexer] Webhook subscriptions cache miss, fetching from DB",
    );
    const freshSubs = await prisma.webhookSubscription.findMany();
    cacheState.subscriptions = { data: freshSubs, cachedAt: now };
  }
  return cacheState.subscriptions.data;
}

/** @internal exported for testing only */
export const FLUSH_BATCH_SIZE = 500;

/**
 * #713 — Persist a whole poll cycle's events with chunked `createMany` calls
 * instead of a `create` per event, preserving the composite-unique P2002-skip
 * semantics via `skipDuplicates` while staying safely under Postgres's
 * 65,535-parameter limit (#1065). Webhook deliveries are also created in
 * bounded chunks for the events that actually landed. Returns the inserted
 * count and the highest ledger among them so the caller can advance its cursor.
 *
 * @internal exported for testing only
 */
export async function flushIndexedEvents(
  data: Prisma.IndexedEventCreateManyInput[],
  batchSize: number = FLUSH_BATCH_SIZE,
): Promise<{ inserted: number; maxInsertedLedger: number | null }> {
  if (data.length === 0) return { inserted: 0, maxInsertedLedger: null };

  const safeBatchSize =
    Number.isFinite(batchSize) && batchSize > 0
      ? Math.floor(batchSize)
      : FLUSH_BATCH_SIZE;

  const insertedIds = new Set<string>();
  for (let i = 0; i < data.length; i += safeBatchSize) {
    const chunk = data.slice(i, i + safeBatchSize);
    await prisma.indexedEvent.createMany({ data: chunk, skipDuplicates: true });

    // `createMany` does not report which rows were skipped, so read back the ids
    // that landed. Deliveries must exist only for newly-persisted events, exactly
    // as the per-event path did after a successful create.
    const insertedRows = await prisma.indexedEvent.findMany({
      where: { id: { in: chunk.map((row) => row.id) } },
      select: { id: true },
    });
    for (const row of insertedRows) {
      insertedIds.add(row.id);
    }
  }

  const records = data.filter((row) => insertedIds.has(row.id));

  for (const record of records) {
    fastify.log.info(
      {
        id: record.id,
        type: record.type,
        contractName: record.contractName,
        ledger: record.ledger,
      },
      "[Indexer] Event indexed",
    );
  }

  const deliverableRecords = records.filter((record) => !record.validationError);
  if (deliverableRecords.length > 0) {
    const subs = await loadWebhookSubscriptions();
    if (subs.length) {
      const deliveries = deliverableRecords.flatMap((record) =>
        subs.map((sub) => ({
          id: `whd_${crypto.randomUUID().replace(/-/g, "")}`,
          indexedEventId: record.id,
          subscriptionId: sub.id,
          url: sub.url,
          event: record,
          signingSecret: sub.signingSecret
            ? encryptField(sub.signingSecret)
            : undefined,
          headers: (sub.headers as Record<string, string> | null) ?? undefined,
        })),
      );
      for (let i = 0; i < deliveries.length; i += safeBatchSize) {
        await (prisma as any).indexedEventWebhookDelivery.createMany({
          data: deliveries.slice(i, i + safeBatchSize),
          skipDuplicates: true,
        });
      }
    }
  }

  const deduped = data.length - records.length;
  if (deduped > 0) {
    indexerDedupEventsTotal.inc(deduped);
  }

  const maxInsertedLedger = records.reduce<number | null>((max, record) => {
    const ledger = typeof record.ledger === "number" ? record.ledger : null;
    if (ledger === null) return max;
    return max === null ? ledger : Math.max(max, ledger);
  }, null);

  return { inserted: records.length, maxInsertedLedger };
}

// ── HTTP API ──────────────────────────────────────────────────────────────────

// Surfaces any route that reaches the network without an auth hook (#664).
// Warn-only by default: it logs and never throws, so it is safe in any merge
// order and changes no request behaviour. Must be registered before the route
// definitions below so Fastify's onRoute hook sees all of them.
auditRouteAuthPolicy(fastify);

fastify.get("/api/health", { config: { rateLimit: false } }, async (_request, reply) => {
  const health = await buildIndexerHealthResponse({queryDatabase: () => prisma.$queryRaw`SELECT 1`,
    pingRedis: () => sharedRedis.ping(),
    redisHealthState,

    
    getQueueJobCounts: () => webhookQueue.getJobCounts(),
    getQueueIsPaused: () => webhookQueue.isPaused(),
    getLatestLedger: () => server.getLatestLedger(),
    latestLedgerCursor,
    latestLedgerSequence,
    lagWarnThreshold: env.INDEXER_LAG_WARN_THRESHOLD,
    startTime,
    service: "indexer",
    version: SERVICE_VERSION,
  });
  const statusCode = health.status === "unhealthy" ? 503 : 200;
  return reply.code(statusCode).send(health);
});

// Issue #67 — paginated events endpoint using the shared PaginatedResponse envelope
// Internal endpoint — requires a valid x-service-token (#117).
fastify.get(
  "/api/events",
  { preValidation: [fastify.serviceAuth] },
  async (request) => {
    const { limit, page, type, topic, contractId, fromLedger, toLedger } =
      EventListQuery.parse(request.query ?? {});

    const where: Record<string, unknown> = {};
    if (type) where.type = type;
    if (topic) where.topics = { has: topic };
    if (contractId) where.contractId = contractId;
    if (fromLedger !== undefined || toLedger !== undefined) {
      const ledgerFilter: Record<string, number> = {};
      if (fromLedger !== undefined) ledgerFilter.gte = fromLedger;
      if (toLedger !== undefined) ledgerFilter.lte = toLedger;
      where.ledger = ledgerFilter;
    }

    const [dbEvents, total] = await Promise.all([
      prisma.indexedEvent.findMany({
        where,
        take: limit,
        skip: (page - 1) * limit,
        orderBy: { indexedAt: "desc" },
      }),
      prisma.indexedEvent.count({ where }),
    ]);

    return {
      data: dbEvents,
      pagination: buildPaginationMeta(page, limit, total),
      latestLedgerCursor,
    };
  },
);

// Issue #68 — replay historical events for a ledger range (all contracts)
// Issue #76 — extended to iterate over all configured contract IDs
// Issue #762 — canonical param names are startLedger/endLedger on both replay
// endpoints; fromLedger/toLedger remain accepted as deprecated aliases for one
// release. Replay range semantics are unchanged.
const LedgerInt = z.number().int().min(1);

const ReplayRangeFields = {
  startLedger: LedgerInt.optional(),
  endLedger: LedgerInt.optional(),
  /** @deprecated alias for startLedger — accepted for one release (#762). */
  fromLedger: LedgerInt.optional(),
  /** @deprecated alias for endLedger — accepted for one release (#762). */
  toLedger: LedgerInt.optional(),
};

/**
 * Resolves the canonical replay range from a body that may use either the
 * canonical startLedger/endLedger names or the deprecated fromLedger/toLedger
 * aliases. Canonical names win when both are supplied.
 *
 * @internal exported for testing only
 */
export function resolveReplayRange(input: {
  startLedger?: number;
  endLedger?: number;
  fromLedger?: number;
  toLedger?: number;
}): { startLedger: number; endLedger: number } {
  return {
    startLedger: input.startLedger ?? input.fromLedger!,
    endLedger: input.endLedger ?? input.toLedger!,
  };
}

const ReplayRangeRefine = (
  d: {
    startLedger?: number;
    endLedger?: number;
    fromLedger?: number;
    toLedger?: number;
  },
  ctx: z.RefinementCtx,
) => {
  const { startLedger, endLedger } = resolveReplayRange(d);
  if (startLedger === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "startLedger is required (fromLedger accepted as a deprecated alias)",
      path: ["startLedger"],
    });
  }
  if (endLedger === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "endLedger is required (toLedger accepted as a deprecated alias)",
      path: ["endLedger"],
    });
  }
  if (
    startLedger !== undefined &&
    endLedger !== undefined &&
    startLedger > endLedger
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "startLedger must be <= endLedger",
    });
  }
};

const ReplayBody = z.object(ReplayRangeFields).superRefine(ReplayRangeRefine);

// Issue #343 — per-contract replay body
const PerContractReplayBody = z
  .object({
    ...ReplayRangeFields,
    force: z.boolean().optional().default(false),
  })
  .superRefine(ReplayRangeRefine);

fastify.post(
  "/api/events/replay",
  {
    preValidation: [fastify.serviceAuth],
    config: {
      rateLimit: {
        max: 60,
        timeWindow: "1 minute",
      },
    },
  },
  async (request, reply) => {
    const { startLedger, endLedger } = resolveReplayRange(
      ReplayBody.parse(request.body),
    );
    const fromLedger = startLedger;
    const toLedger = endLedger;

    const range = toLedger - fromLedger;
    if (range > MAX_REPLAY_LEDGER_RANGE) {
      const message = `Ledger range exceeds maximum of ${MAX_REPLAY_LEDGER_RANGE} (requested ${range})`;
      const details = {
        startLedger,
        endLedger,
        fromLedger,
        toLedger,
        maxRange: MAX_REPLAY_LEDGER_RANGE,
      };
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ErrorCodes.VALIDATION_ERROR,
            message,
            details,
            request.id,
          ),
        );
    }

    // Any in-flight replay counts, not just one, when the worker runs jobs concurrently (#1095).
    const activeReplay = getActiveReplayJob().find((job) => {
      const data = job.data as
        | { fromLedger?: number; toLedger?: number }
        | undefined;
      return data?.fromLedger === fromLedger && data?.toLedger === toLedger;
    });
    if (activeReplay) {
      return reply.code(409).send(
        createErrorResponse(
          "CONFLICT",
          `A replay for ledger range ${fromLedger}-${toLedger} is already in progress`,
          { jobId: activeReplay?.id, fromLedger, toLedger },
          request.id,
        ),
      );
    }

    let job;
    try {
      job = await replayQueue.add("replay", { fromLedger, toLedger });
    } catch (err) {
      fastify.log.error(
        { err, fromLedger, toLedger, reqId: request.id },
        "[Indexer] Failed to enqueue replay job",
      );
      return reply.code(503).send(
        createErrorResponse(
          "SERVICE_UNAVAILABLE",
          "Replay queue is temporarily unavailable",
          undefined,
          request.id,
        ),
      );
    }

    return reply.code(202).send({
      jobId: job.id,
      status: "queued",
      startLedger,
      endLedger,
      fromLedger,
      toLedger,
      range,
    });
  },
);

// Issue #343 — per-contract replay endpoint
fastify.post<{ Params: { contractId: string }; Body: unknown }>(
  "/api/events/replay/contract/:contractId",
  {
    preValidation: [fastify.serviceAuth],
    config: {
      rateLimit: {
        max: 60,
        timeWindow: "1 minute",
      },
    },
  },
  async (request, reply) => {
    const { contractId } = request.params;

    // Validate that the contract ID is in the monitored list
    if (!CONTRACT_IDS.includes(contractId)) {
      return reply.code(422).send(
        createErrorResponse(
          ErrorCodes.VALIDATION_ERROR,
          `Contract ID ${contractId} is not monitored by this indexer`,
          { contractId, monitoredContracts: CONTRACT_IDS },
          request.id,
        ),
      );
    }

    const parsedContractReplay = PerContractReplayBody.parse(request.body);
    const { startLedger, endLedger } = resolveReplayRange(parsedContractReplay);
    const force = parsedContractReplay.force ?? false;

    const range = endLedger - startLedger;
    if (range > MAX_REPLAY_LEDGER_RANGE) {
      const message = `Ledger range exceeds maximum of ${MAX_REPLAY_LEDGER_RANGE} (requested ${range})`;
      const details = {
        startLedger,
        endLedger,
        fromLedger: startLedger,
        toLedger: endLedger,
        maxRange: MAX_REPLAY_LEDGER_RANGE,
      };
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ErrorCodes.VALIDATION_ERROR,
            message,
            details,
            request.id,
          ),
        );
    }

    const activeContractReplay = getActiveReplayJob().find((job) => {
      const data = job.data as
        | { contractId?: string; fromLedger?: number; toLedger?: number }
        | undefined;
      return (
        data?.contractId === contractId &&
        data?.fromLedger === startLedger &&
        data?.toLedger === endLedger
      );
    });
    if (activeContractReplay) {
      return reply.code(409).send(
        createErrorResponse(
          "CONFLICT",
          `A replay for contract ${contractId} over ledger range ${startLedger}-${endLedger} is already in progress`,
          {
            jobId: activeContractReplay?.id,
            contractId,
            fromLedger: startLedger,
            toLedger: endLedger,
          },
          request.id,
        ),
      );
    }

    let job;
    try {
      job = await replayQueue.add("replay-contract", {
        contractId,
        fromLedger: startLedger,
        toLedger: endLedger,
        force,
      });
    } catch (err) {
      fastify.log.error(
        { err, contractId, fromLedger: startLedger, toLedger: endLedger, reqId: request.id },
        "[Indexer] Failed to enqueue per-contract replay job",
      );
      return reply.code(503).send(
        createErrorResponse(
          "SERVICE_UNAVAILABLE",
          "Replay queue is temporarily unavailable",
          undefined,
          request.id,
        ),
      );
    }

    return reply.code(202).send({
      jobId: job.id,
      status: "queued",
      contractId,
      startLedger,
      endLedger,
      fromLedger: startLedger,
      toLedger: endLedger,
      force,
      range,
    });
  },
);

const REPLAY_JOB_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

// Issue #229 — replay job progress status
// Internal endpoint — job introspection leaks worker activity to anonymous
// callers, so it requires a valid x-service-token like the other replay
// routes (#659).
fastify.get<{ Params: { jobId: string } }>(
  "/api/events/replay/:jobId/status",
  { preValidation: [fastify.serviceAuth] },
  async (request, reply) => {
    const { jobId } = request.params;
    if (!REPLAY_JOB_ID_REGEX.test(jobId)) {
      return reply.code(400).send(
        createErrorResponse(
          ErrorCodes.VALIDATION_ERROR,
          "Invalid jobId format",
          { jobId },
          request.id,
        ),
      );
    }
    try {
      const raw = await sharedRedis.get(
        `${PROGRESS_KEY_PREFIX}${jobId}`,
      );
      if (!raw) {
        return reply.code(404).send(
          createErrorResponse(
            ErrorCodes.NOT_FOUND,
            `Replay job ${jobId} not found`,
            undefined,
            request.id,
          ),
        );
      }
      const progress = JSON.parse(raw);
      return { jobId, ...progress };
    } catch (err) {
      fastify.log.warn(
        { err, jobId },
        "[Indexer] Failed to read replay progress",
      );
      return reply.code(500).send(
        createErrorResponse(
          ErrorCodes.INTERNAL_ERROR,
          "Failed to read replay progress",
          undefined,
          request.id,
        ),
      );
    }
  },
);

// Issue #346 — cleanup trigger with optional dry-run
fastify.post(
  "/api/events/cleanup",
  {
    preValidation: [fastify.serviceAuth],
  },
  async (request, reply) => {
    let dryRun = false;
    try {
      ({ dryRun } = CleanupQuery.parse(request.query ?? {}));
    } catch (err) {
      fastify.log.warn(
        { err, reqId: request.id },
        "[Indexer] Invalid cleanup query",
      );
      return reply.code(400).send(
        createErrorResponse(
          ErrorCodes.INVALID_REQUEST,
          err instanceof Error ? err.message : "Invalid cleanup query",
          undefined,
          request.id,
        ),
      );
    }

    // Only run the dry-run preview queries when dryRun=true; a real run
    // executes deleteMany directly to avoid redundant count/size queries (#1065).
    if (dryRun) {
      const preview = (await cleanupOldEvents(true)) as CleanupDryRunResult;
      return reply
        .code(200)
        .send({ status: "dry-run", ...preview, deletedCount: 0 });
    }
    const deletedCount = (await cleanupOldEvents(false)) as number;
    const retentionDays =
      Number.isFinite(env.EVENT_RETENTION_DAYS) && env.EVENT_RETENTION_DAYS > 0
        ? env.EVENT_RETENTION_DAYS
        : 0;
    return reply.code(200).send({
      status: "completed",
      wouldDelete: deletedCount,
      totalSizeBytes: 0,
      retentionDays,
      oldestEventDate: "",
      deletedCount,
    });
  },
);

// Issue #70 — webhook subscription CRUD
// #569 — headers is optional: merchant-configured custom headers (idempotency
// keys, auth tokens, etc.) sent with every delivery attempt, including retries.
const WebhookBody = z.object({
  url: WebhookUrlSchema,
  merchantId: StellarAddressSchema,
  // Caller-supplied signing secret, or omitted to have one generated (#1242).
  signingSecret: z.string().min(16).optional(),
  headers: WebhookHeadersSchema.optional(),
});

fastify.post(
  "/api/webhooks",
  { preValidation: [fastify.serviceAuth] },
  async (request, reply) => {
    const { url, merchantId, signingSecret, headers } = WebhookBody.parse(
      request.body,
    );

    // #1245 — WebhookUrlSchema only checks the hostname string pattern (and
    // only in production). Reuse the same full DNS-resolving SSRF check the
    // test-ping endpoint already applies (#900/#1079) so registration can't
    // be used to point a webhook at a private, loopback, link-local, or
    // cloud-metadata target via DNS rebinding or an IPv4-mapped IPv6
    // literal. There is no host allowlist for registration itself (any
    // public host is a legitimate webhook target), so "*" is passed to
    // satisfy validateWebhookTestTarget's allowlist check without
    // restricting which public hosts may be registered.
    const targetValidation = await validateWebhookTestTarget(url, ["*"]);
    if (!targetValidation.allowed) {
      return reply.code(400).send(
        createErrorResponse(
          ErrorCodes.VALIDATION_ERROR,
          targetValidation.reason ?? "Webhook URL is not allowed",
          undefined,
          request.id,
        ),
      );
    }

    // Standard UUID v4, not the legacy "wh_"-prefixed id — the gateway
    // validates subscriptionId as a UUID (#1242).
    const id = crypto.randomUUID();
    const plaintextSecret = signingSecret ?? crypto.randomBytes(32).toString("hex");
    const sub = await prisma.$transaction(async (tx) => {
      const created = await tx.webhookSubscription.create({
        data: {
          id,
          url,
          merchantId,
          // Encrypted at rest, same as every other signingSecret write (#617).
          signingSecret: encryptField(plaintextSecret),
          headers: headers ?? undefined,
        },
      });
      await logAuditEvent(
        "webhook.registered",
        "webhook",
        created.id,
        // Never write the (encrypted) secret into the audit trail.
        { before: null, after: { ...created, signingSecret: undefined } },
        request,
        tx as unknown as Parameters<typeof logAuditEvent>[5],
      );
      return created;
    });
    cacheState.subscriptions = null; // Invalidate cache
    // The plaintext secret is only ever shown here, at creation time.
    return reply.code(201).send({ ...sub, signingSecret: plaintextSecret });
  },
);

fastify.get(
  "/api/webhooks",
  { preValidation: [fastify.serviceAuth] },
  async () => {
    return prisma.webhookSubscription.findMany({
      select: {
        id: true,
        url: true,
        createdAt: true,
        merchantId: true,
        headers: true,
        lastTestedAt: true,
        lastTestStatus: true,
        lastTestStatusCode: true,
      },
      orderBy: { createdAt: "desc" },
    });
  },
);

fastify.delete<{ Params: { id: string }; Querystring: { merchantId?: string } }>(
  "/api/webhooks/:id",
  { preValidation: [fastify.serviceAuth] },
  async (request, reply) => {
    const { id } = request.params;
    const queryMerchantId =
      typeof request.query?.merchantId === "string"
        ? request.query.merchantId.trim() || undefined
        : undefined;
    const rawHeaderMerchantId = request.headers["x-merchant-id"];
    const headerMerchantId =
      typeof rawHeaderMerchantId === "string"
        ? rawHeaderMerchantId.trim() || undefined
        : Array.isArray(rawHeaderMerchantId)
          ? rawHeaderMerchantId[0]?.trim() || undefined
          : undefined;
    const callerMerchantId = queryMerchantId ?? headerMerchantId;

    const existing = await prisma.webhookSubscription.findUnique({
      where: { id },
    });
    if (!existing) {
      return reply.code(404).send(
        createErrorResponse(
          ErrorCodes.NOT_FOUND,
          `Webhook subscription ${id} not found`,
          undefined,
          request.id,
        ),
      );
    }
    if (callerMerchantId && existing.merchantId !== callerMerchantId) {
      return reply.code(403).send(
        createErrorResponse(
          ErrorCodes.FORBIDDEN,
          "Cannot delete webhook subscription owned by another merchant",
          undefined,
          request.id,
        ),
      );
    }
    await prisma.$transaction(async (tx) => {
      await tx.webhookSubscription.delete({ where: { id } });
      await logAuditEvent(
        "webhook.deleted",
        "webhook",
        id,
        { before: existing, after: null },
        request,
        tx as unknown as Parameters<typeof logAuditEvent>[5],
      );
    });
    cacheState.subscriptions = null; // Invalidate cache
    return reply.code(204).send();
  },
);

fastify.post<{ Params: { id: string }; Querystring: { merchantId?: string } }>(
  "/api/webhooks/:id/test",
  { preValidation: [fastify.serviceAuth] },
  async (request, reply) => {
    const { id } = request.params;
    const { merchantId: callerMerchantId } = request.query;
    const existing = await prisma.webhookSubscription.findUnique({
      where: { id },
    });

    if (!existing) {
      return reply.code(404).send(
        createErrorResponse(
          ErrorCodes.NOT_FOUND,
          `Webhook subscription ${id} not found`,
          undefined,
          request.id,
        ),
      );
    }

    // #624: this route sits behind serviceAuth (any trusted internal caller,
    // not a merchant-identity check), so it has no auth boundary of its own
    // for *which* merchant is allowed to test *which* subscription. The
    // merchant-facing api-gateway route already rejects a cross-merchant
    // test before ever calling this one, and forwards its own verified
    // caller as `?merchantId=`. Re-checking it here is defense in depth: a
    // future internal caller that skips that pre-check (or a stale/replayed
    // request) cannot silently poison another merchant's subscription
    // status. A subscription without a merchantId (a global/system
    // subscription) has no owner to check against here — see the analogous
    // gap already called out for the gateway route in issue #624.
    if (
      existing.merchantId &&
      callerMerchantId &&
      existing.merchantId !== callerMerchantId
    ) {
      return reply.code(403).send(
        createErrorResponse(ErrorCodes.FORBIDDEN, "Cannot test webhook subscription owned by another merchant"),
      );
    }

    // Restrict webhook test endpoint to configured allowlist and block private/loopback ranges (#900)
    const targetValidation = await validateWebhookTestTarget(
      existing.url,
      env.WEBHOOK_TEST_ALLOWED_HOSTS,
    );
    if (!targetValidation.allowed) {
      return reply.code(400).send(
        createErrorResponse(
          ErrorCodes.VALIDATION_ERROR,
          targetValidation.reason ?? "Webhook test target URL is not allowed",
          undefined,
          request.id,
        ),
      );
    }

    const payload = {
      type: "test",
      timestamp: new Date().toISOString(),
      subscriptionId: id,
      test: true,
    };

    const job = await webhookQueue.add(
      "deliver",
      {
        url: existing.url,
        event: payload,
        version: "1.0",
        signingSecret: existing.signingSecret ?? undefined,
        subscriptionId: existing.id,
        headers:
          (existing.headers as Record<string, string> | null) ?? undefined,
        traceId: (request as any).traceId ?? request.headers["x-trace-id"] ?? undefined,
        eventId: `webhook_test_${id}_${Date.now()}`,
      },
      { attempts: 1 },
    );

    try {
      const finished = await Promise.race([
        job.waitUntilFinished(webhookQueueEvents),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Webhook test delivery timed out")), env.WRITE_TIMEOUT_MS),
        ),
      ]);

      const testedAt = new Date();
      await prisma.webhookSubscription.update({
        where: { id },
        data: {
          lastTestedAt: testedAt,
          lastTestStatus: "success",
          lastTestStatusCode: 200,
        },
      });
      return { success: true, statusCode: 200 };
    } catch (err: any) {
      let statusCode = null;
      let errorMsg = err.message || String(err);
      const match = errorMsg.match(/HTTP (\d+) from/);
      if (match) {
        statusCode = parseInt(match[1], 10);
        errorMsg = `HTTP ${statusCode}`;
      } else if (errorMsg.includes("connect ECONNREFUSED")) {
        errorMsg = "connect ECONNREFUSED";
      }

      const testedAt = new Date();
      await prisma.webhookSubscription.update({
        where: { id },
        data: {
          lastTestedAt: testedAt,
          lastTestStatus: "failed",
          lastTestStatusCode: statusCode,
        },
      });

      const response: any = { success: false, error: errorMsg };
      if (statusCode) response.statusCode = statusCode;
      return response;
    }
  },
);

// ── Admin: dead-letter queue (#354, #1063) ───────────────────────────────────

const DEFAULT_DEAD_LETTER_LIMIT = 50;
const MAX_DEAD_LETTER_LIMIT = 200;

fastify.get(
  "/api/admin/webhooks/dead-letter",
  { preValidation: [fastify.serviceAuth] },
  async (request, reply) => {
    const query = (request.query ?? {}) as {
      limit?: number | string;
      offset?: number | string;
    };

    let safeLimit = DEFAULT_DEAD_LETTER_LIMIT;
    if (query.limit !== undefined) {
      const parsedLimit =
        typeof query.limit === "string" && query.limit.trim() === ""
          ? Number.NaN
          : Number(query.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > MAX_DEAD_LETTER_LIMIT
      ) {
        return reply.code(400).send(
          createErrorResponse(
            ErrorCodes.VALIDATION_ERROR,
            `limit must be an integer between 1 and ${MAX_DEAD_LETTER_LIMIT}`,
            { limit: query.limit, min: 1, max: MAX_DEAD_LETTER_LIMIT },
            request.id,
          ),
        );
      }
      safeLimit = parsedLimit;
    }

    const safeOffset = Math.max(Number(query.offset) || 0, 0);

    const jobs = await dlqQueue.getJobs(
      ["failed"],
      safeOffset,
      safeOffset + safeLimit - 1,
    );
    const total = await dlqQueue.getJobCounts("failed");

    return {
      data: jobs.map((job) => ({
        id: job.id,
        url: job.data.url,
        event: job.data.event,
        failedAt: (job.data as any).failedAt,
        error: (job.data as any).error,
        attempts: (job.data as any).attempts,
        originalJobId: (job.data as any).originalJobId,
        timestamp: job.timestamp,
      })),
      pagination: { total: total.failed, limit: safeLimit, offset: safeOffset },
    };
  },
);

async function resolveSubscriptionSigningSecret(
  subscriptionId?: string,
  url?: string,
): Promise<string | undefined> {
  let subscription: Pick<WebhookSubscription, "signingSecret"> | null = null;
  if (subscriptionId) {
    subscription = await prisma.webhookSubscription.findUnique({
      where: { id: subscriptionId },
      select: { signingSecret: true },
    });
  } else if (url) {
    subscription = await prisma.webhookSubscription.findFirst({
      where: { url },
      orderBy: { createdAt: "desc" },
      select: { signingSecret: true },
    });
  }
  return subscription?.signingSecret
    ? decryptField(subscription.signingSecret)
    : undefined;
}

fastify.post<{ Params: { id: string } }>(
  "/api/admin/webhooks/dead-letter/:id/replay",
  { preValidation: [fastify.serviceAuth] },
  async (request, reply) => {
    const { id } = request.params;
    const job = await dlqQueue.getJob(id);
    if (!job) {
      return reply.code(404).send(
        createErrorResponse(ErrorCodes.NOT_FOUND, `DLQ job ${id} not found`),
      );
    }

    const subscriptionId =
      typeof job.data.subscriptionId === "string"
        ? job.data.subscriptionId
        : typeof (job.data.event as Record<string, unknown> | undefined)
              ?.subscriptionId === "string"
          ? ((job.data.event as Record<string, unknown>)
              .subscriptionId as string)
          : undefined;

    // Re-fetch and decrypt signingSecret from the subscription record because
    // dead-letter payloads strip plaintext secrets before persisting (#1064).
    const signingSecret = await resolveSubscriptionSigningSecret(
      subscriptionId,
      job.data.url,
    );

    // Re-enqueue on the main webhook delivery queue. Custom headers
    // (Authorization, X-Idempotency-Key, ...) live on job.data.headers
    // alongside url/event (see dispatchPendingWebhookDeliveries and the
    // webhookWorker "failed" handler) — omitting it here meant a replayed
    // delivery arrived without the merchant's expected auth header and was
    // rejected (#614).
    try {
      await webhookQueue.add("deliver", {
        url: job.data.url,
        event: (job.data.event ?? {}) as Record<string, unknown>,
        signingSecret,
        subscriptionId,
        headers: job.data.headers,
        // #1261: preserve the original delivery's eventId (buildDeadLetterPayload
        // spreads the failed job's own data, so it survives into the DLQ
        // archive) so this replay still dedupes correctly. Jobs dead-lettered
        // before this fix existed have neither field; fall back to the DLQ
        // entry's own id so a replay is still eventId-tagged rather than
        // bypassing dedup entirely.
        eventId:
          (job.data as Record<string, unknown>).eventId ??
          (job.data as Record<string, unknown>).originalJobId ??
          id,
      });
    } catch (err) {
      fastify.log.error(
        { err, jobId: id, url: job.data.url },
        "[Indexer] Failed to re-enqueue DLQ job to webhook queue",
      );
      return reply.code(503).send(
        createErrorResponse(
          "SERVICE_UNAVAILABLE",
          "Webhook queue unavailable; failed to re-enqueue dead-letter job",
          undefined,
          request.id,
        ),
      );
    }

    // Remove from DLQ
    await job.remove();

    fastify.log.info(
      { jobId: id, url: job.data.url },
      "[Indexer] DLQ job replayed",
    );
    return { status: "requeued", jobId: id, url: job.data.url };
  },
);

// ── Stellar RPC polling loop (#1057) ─────────────────────────────────────────

export const POLL_LEADER_LOCK_KEY = "lock:indexer:poll-events";
const POLL_LEADER_LOCK_TTL_MS = Math.max(env.POLL_TIMEOUT_MS * 2, 30_000);
const RELEASE_POLL_LOCK_SCRIPT = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

export interface PollLeaderLockClient {
  set(
    key: string,
    value: string,
    millisecondsToken: "PX",
    milliseconds: number,
    nx: "NX",
  ): Promise<"OK" | string | null>;
  eval(
    script: string,
    numkeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

export interface PollCycleDependencies {
  redis?: PollLeaderLockClient;
  rpcServer?: Pick<typeof server, "getLatestLedger" | "getEvents">;
  flushEvents?: typeof flushIndexedEvents;
  dispatchWebhooks?: typeof dispatchPendingWebhookDeliveries;
  getCursor?: () => number | null | undefined;
  setCursor?: (cursor: number | undefined) => void;
  getLatestSequence?: () => number | undefined;
  setLatestSequence?: (seq: number | undefined) => void;
  getIndexFromLedger?: () => string | undefined;
}

/** @internal exported for testing */
export function getLatestLedgerCursor(): number | undefined {
  return latestLedgerCursor;
}

/** @internal exported for testing */
export function setLatestLedgerCursor(cursor: number | undefined): void {
  latestLedgerCursor = cursor;
}

function resolveConfiguredStartLedger(
  indexFromLedger: string | undefined,
): number | undefined {
  if (!indexFromLedger) return undefined;
  const parsed = parseInt(indexFromLedger, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
}

/**
 * Races `promise` against a timeout of `timeoutMs` milliseconds, always
 * clearing the `setTimeout` handle in `finally` so successful polls never
 * leak pending timers (#1058).
 *
 * @internal exported for testing only
 */
export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface PolledEventLike {
  id?: unknown;
  topic: unknown;
  value: xdr.ScVal;
  contractId?: { toString(): string } | null;
  ledger: number;
}

/**
 * Decodes topics and value for a polled Soroban event, validates its payload,
 * and builds the `IndexedEvent` row. Events that fail schema validation are
 * logged with full event context, counted via `indexerValidationErrorsTotal`,
 * and returned with `validationError` populated so they are persisted
 * (dead-lettered) rather than silently skipped (#1058). Returns `null` only
 * when XDR decoding itself fails.
 *
 * @internal exported for testing only
 */
export function preparePolledEvent(
  evt: PolledEventLike,
): Prisma.IndexedEventCreateManyInput | null {
  const topics = decodeEventTopics(evt.topic);
  const eventType = topics[0] ?? "unknown";
  const decodedPayload = decodeScVal(evt.value, eventType);
  const resolvedContractId = evt.contractId
    ? evt.contractId.toString()
    : CONTRACT_IDS[0];
  const contractName = getContractName(resolvedContractId);
  const stellarId = typeof evt.id === "string" ? evt.id : null;

  // A malformed payload is logged by decodeScVal and skipped so one bad
  // event cannot stall the cycle; later events are still processed.
  if (decodedPayload === undefined) {
    return null;
  }

  const rawValue =
    typeof (evt.value as { toXDR?: unknown })?.toXDR === "function"
      ? evt.value.toXDR("base64")
      : "";

  const validationError = validatePayload(eventType, decodedPayload);
  if (validationError !== null) {
    indexerValidationErrorsTotal.inc({
      contractId: resolvedContractId,
      type: eventType,
    });
    fastify.log.warn(
      {
        stellarId,
        contractId: resolvedContractId,
        contractName,
        ledger: evt.ledger,
        type: eventType,
        topics,
        validationError,
      },
      "[Indexer] Event failed schema validation — dead-lettering with validationError",
    );
  }

  return {
    id: "evt_" + crypto.randomUUID().replace(/-/g, ""),
    stellarId,
    contractId: resolvedContractId,
    contractName,
    topics,
    type: eventType,
    rawValue,
    decodedPayload:
      decodedPayload !== null ? (decodedPayload as any) : undefined,
    validationError: validationError ?? undefined,
    ledger: evt.ledger,
    indexedAt: new Date(),
  };
}

/**
 * Executes a single poll cycle under a Redis distributed leader lock (#1057).
 *
 * Guarantees:
 *   1. Only one replica polls at a time (Redis SET NX PX + atomic Lua release).
 *   2. Never falls back to startLedger: 0 when latestLedgerCursor is null/undefined;
 *      uses configured INDEX_FROM_LEDGER or the latest ledger sequence from RPC.
 *   3. Only advances latestLedgerCursor after flushIndexedEvents commits.
 *
 * @internal exported for testing
 */
export async function runPollCycle(
  deps: PollCycleDependencies = {},
): Promise<number> {
  const redisClient = deps.redis ?? sharedRedis;
  const rpcServer = deps.rpcServer ?? server;
  const flushEvents = deps.flushEvents ?? flushIndexedEvents;
  const dispatchWebhooks =
    deps.dispatchWebhooks ?? dispatchPendingWebhookDeliveries;
  const getCursor = deps.getCursor ?? (() => latestLedgerCursor);
  const setCursor =
    deps.setCursor ??
    ((next: number | undefined) => {
      latestLedgerCursor = next;
    });
  const getLatestSequence =
    deps.getLatestSequence ?? (() => latestLedgerSequence);
  const setLatestSequence =
    deps.setLatestSequence ??
    ((seq: number | undefined) => {
      latestLedgerSequence = seq;
    });
  const getIndexFromLedger =
    deps.getIndexFromLedger ?? (() => env.INDEX_FROM_LEDGER);


  const pollStart = Date.now();
  let aborted = false;

  // 1. Acquire Redis distributed leader lock so only one replica polls at a time (#1057)
  let lockAcquired = false;
  const lockToken = crypto.randomUUID();
  try {
    const res = await redisClient.set(
      POLL_LEADER_LOCK_KEY,
      lockToken,
      "PX",
      POLL_LEADER_LOCK_TTL_MS,
      "NX",
    );
    lockAcquired = res === "OK";
  } catch (lockErr) {
    fastify.log.warn(
      { err: lockErr },
      "[Indexer] Failed to acquire poll leader lock — skipping cycle",
    );
    pollCyclesCounter.inc({ status: "lock_error" });
    return currentBackoff;
  }

  if (!lockAcquired) {
    fastify.log.debug(
      "[Indexer] Poll leader lock held by another replica — skipping cycle",
    );
    pollCyclesCounter.inc({ status: "skipped_not_leader" });
    return currentBackoff;
  }

  try {
    // On each poll, fetch the latest Stellar ledger to track lag and provide a
    // fallback starting ledger when latestLedgerCursor is not yet initialized.
    try {
      const latest = await rpcServer.getLatestLedger();
      setLatestSequence(latest.sequence);
    } catch {
      // Cannot reach the network; keep the previous sequence for lag computation
    }

    const currentCursor = getCursor();
    const configuredStartLedger = resolveConfiguredStartLedger(
      getIndexFromLedger(),
    );
    const currentTip = getLatestSequence();

    // Never fall back to ledger 0 (#1057): require an existing valid cursor, a
    // configured INDEX_FROM_LEDGER (>= 1), or a fetched network tip (>= 1).
    const startLedger =
      currentCursor !== undefined &&
      currentCursor !== null &&
      currentCursor >= 1
        ? currentCursor
        : (configuredStartLedger ??
          (currentTip !== undefined && currentTip >= 1
            ? currentTip
            : undefined));

    if (startLedger === undefined) {
      currentBackoff = BASE_BACKOFF;
      pollDurationHistogram.observe((Date.now() - pollStart) / 1000);
      pollCyclesCounter.inc({ status: "success" });
      return currentBackoff;
    }

    const perLedgerTimeoutMs = env.POLL_TIMEOUT_MS;

    // Wrap rpcServer.getEvents() with per-ledger timeout (#565, #1058)
    let response: Awaited<ReturnType<typeof server.getEvents>>;
    try {
      response = await raceWithTimeout(
        rpcServer.getEvents({
          startLedger,
          filters: CONTRACT_IDS.map((contractId) => ({
            type: "contract" as const,
            contractIds: [contractId],
            topics: [],
          })),
          limit: 100,
        }),
        perLedgerTimeoutMs,
        "PER_LEDGER_TIMEOUT",
      );
      consecutiveSkips = 0;
    } catch (err: unknown) {
      if (err instanceof Error && err.message === "PER_LEDGER_TIMEOUT") {
        indexerLedgerTimeoutsCounter.inc();
        consecutiveSkips++;
        fastify.log.warn(
          { consecutiveSkips, perLedgerTimeoutMs },
          "[Indexer] Per-ledger timeout — skipping stuck ledger",
        );
        if (consecutiveSkips >= MAX_CONSECUTIVE_SKIPS) {
          currentBackoff = Math.min(currentBackoff * 2, MAX_BACKOFF);
          indexerPollBackoffGauge.set(currentBackoff);
          fastify.log.error(
            { consecutiveSkips, backoff: currentBackoff },
            "[Indexer] Too many consecutive timeouts — backing off",
          );
        }
        indexerLedgerSkipsCounter.inc();
        pollCyclesCounter.inc({ status: "timeout" });
        pollDurationHistogram.observe((Date.now() - pollStart) / 1000);
        return currentBackoff;
      }
      throw err;
    }

    const timeoutMs = env.POLL_TIMEOUT_MS;

    if (response.events && response.events.length > 0) {
      // #713 / #1058 — accumulate the cycle's events and write them in one
      // batch instead of one create per event (and one delivery createMany per
      // event). Every decoded event becomes its own row, including events
      // carrying a validationError (dead-lettered without webhook dispatch).
      const pendingEvents: Prisma.IndexedEventCreateManyInput[] = [];
      let skippedEventCount = 0;

      for (const evt of response.events) {
        if (aborted) break;
        const elapsed = Date.now() - pollStart;
        if (elapsed > timeoutMs) {
          fastify.log.warn(
            { elapsed, timeoutMs },
            "[Indexer] Poll cycle timeout exceeded — aborting",
          );
          aborted = true;
          break;
        }

        const prepared = preparePolledEvent(evt);
        if (prepared === null) {
          skippedEventCount++;
          continue;
        }

        pendingEvents.push(prepared);
        eventsFetchedCounter.inc({ contractId: prepared.contractId });
      }

      if (skippedEventCount > 0) {
        fastify.log.warn(
          { skipped: skippedEventCount, processed: pendingEvents.length },
          "[Indexer] Skipped events that failed XDR decode",
        );
      }

      if (pendingEvents.length > 0) {
        // Advance latestLedgerCursor ONLY after flushEvents commits (#1057).
        // If flushEvents throws, we jump to catch without mutating the cursor.
        const { maxInsertedLedger } = await flushEvents(pendingEvents);
        const maxPendingLedger = pendingEvents.reduce<number | null>(
          (max, evt) => (max === null ? evt.ledger : Math.max(max, evt.ledger)),
          null,
        );
        const committedLedger = maxInsertedLedger ?? maxPendingLedger;
        if (committedLedger !== null) {
          setCursor(Math.max(startLedger, committedLedger + 1));
        }
      } else if (!aborted) {
        const maxSkippedLedger = response.events.reduce<number | null>(
          (max, evt) => (max === null ? evt.ledger : Math.max(max, evt.ledger)),
          null,
        );
        if (maxSkippedLedger !== null) {
          setCursor(Math.max(startLedger, maxSkippedLedger + 1));
        }
      }

      // #712 — one dispatch pass per poll cycle, after all writes for the cycle
      // have landed. Aborted cycles leave deliveries pending for the next pass.
      if (!aborted) {
        await dispatchWebhooks();
      }
    } else if (!aborted) {
      const tip = getLatestSequence();
      if (tip !== undefined && tip >= 1) {
        setCursor(Math.max(startLedger, tip));
      } else if (currentCursor === undefined || currentCursor === null) {
        setCursor(startLedger);
      }
    }

    const updatedCursor = getCursor();
    const updatedTip = getLatestSequence();

    // Warn if the indexer is too far behind the network tip
    if (updatedTip !== undefined && !aborted) {
      const lag = updatedTip - (updatedCursor ?? startLedger);
      if (lag > env.INDEXER_LAG_WARN_THRESHOLD) {
        fastify.log.warn(
          { lag, threshold: env.INDEXER_LAG_WARN_THRESHOLD },
          "[Indexer] Indexer lag exceeds threshold",
        );
      }
    }

    // Issue #345 — Update lag metrics after each poll cycle
    if (updatedTip !== undefined) {
      indexerNetworkTipLedgerGauge.set(updatedTip);
      const currentLag = updatedTip - (updatedCursor ?? updatedTip);
      for (const contractId of CONTRACT_IDS) {
        indexerLagGauge.set({ contractId }, currentLag);
      }
    } else {
      // Network tip unavailable — set lag to -1
      for (const contractId of CONTRACT_IDS) {
        indexerLagGauge.set({ contractId }, -1);
      }
    }

    if (updatedCursor !== undefined && updatedCursor !== null) {
      indexerLastIndexedLedgerGauge.set(updatedCursor);
    }

    calculateBackoffAfterSuccess();
    pollDurationHistogram.observe((Date.now() - pollStart) / 1000);
    pollCyclesCounter.inc({ status: "success" });
    return currentBackoff;
  } catch (err) {
    fastify.log.error(`[Indexer] Polling error: ${err}`);
    pollCyclesCounter.inc({ status: "error" });
    const backoffMs = calculateBackoffAfterError(err);
    const jitter = backoffMs * (0.75 + Math.random() * 0.5);
    fastify.log.info(
      `[Indexer] Retrying in ${Math.round(jitter)}ms (backoff: ${backoffMs}ms)`,
    );
    return jitter;
  } finally {
    if (lockAcquired) {
      await redisClient.eval(RELEASE_POLL_LOCK_SCRIPT, 1, POLL_LEADER_LOCK_KEY, lockToken).catch((releaseErr) => {
        fastify.log.warn(
          { err: releaseErr },
          "[Indexer] Failed to release poll leader lock",
        );
      });
    }
  }
}

// #1248: persists the poll loop's real scan progress after every cycle,
// independent of whether the cycle found any matching event -- so a quiet
// ledger range still advances the resume point `discoverStartLedger` will
// use after a restart, instead of stalling at the last ledger that
// actually had an event.
/** @internal exported for testing */
export async function persistScannedLedger(ledger: number): Promise<void> {
  try {
    await prisma.indexerCursor.upsert({
      where: { id: "singleton" },
      create: { id: "singleton", lastScannedLedger: ledger },
      update: { lastScannedLedger: ledger },
    });
  } catch (err) {
    fastify.log.warn(
      { err: String(err), ledger },
      "[Indexer] Failed to persist poll cursor",
    );
  }
}

async function pollEvents() {
  const nextDelayMs = await runPollCycle();
  const scannedTo = getLatestLedgerCursor();
  if (scannedTo !== undefined) {
    await persistScannedLedger(scannedTo);
  }
  setTimeout(pollEvents, nextDelayMs);
}

/**
 * Builds the Prisma `where` clause for the DB cleanup query.
 * Extracted as a pure function so it can be unit-tested without a DB connection.
 *
 * @internal exported for testing only
 */
export function buildCleanupWhere(
  retentionDays: number,
  now: Date,
): { indexedAt: { lt: Date } } | null {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return null;
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  return { indexedAt: { lt: cutoff } };
}

/**
 * Deletes IndexedEvent rows from the database that are older than
 * `EVENT_RETENTION_DAYS`. Returns the number of rows deleted (or a dry-run result).
 *
 * When `EVENT_RETENTION_DAYS` is 0 (the default), cleanup is disabled and the
 * function returns 0 immediately.
 */
// #1247: the cleanup scheduler runs independently on every replica, so the
// actual delete must be mutually exclusive across them, the same way the
// poll loop already guards itself (`POLL_LEADER_LOCK_KEY`). The dry-run
// preview path never reaches this lock — it's read-only, so there's
// nothing to race.
export const CLEANUP_LEADER_LOCK_KEY = "lock:indexer:cleanup";
const CLEANUP_LEADER_LOCK_TTL_MS = 10 * 60 * 1000;

// #1247: `webhookQueue.getJobs` previously had no bound, loading every
// active/waiting/delayed job into memory just to read off each one's
// event id. This caps that read; a queue deeper than this is already
// backed up enough that cleanup should defer to the next cycle for the
// overflow rather than hold memory proportional to the whole queue.
const MAX_CLEANUP_ACTIVE_JOBS_CHECK = 5000;

export async function cleanupOldEvents(
  dryRun?: boolean,
  redis: PollLeaderLockClient = sharedRedis,
): Promise<number | CleanupDryRunResult> {
  const retentionDays = env.EVENT_RETENTION_DAYS;
  const where = buildCleanupWhere(retentionDays, new Date());
  if (!where) {
    if (dryRun)
      return {
        wouldDelete: 0,
        totalSizeBytes: 0,
        retentionDays: 0,
        oldestEventDate: "",
      };
    return 0;
  }

  if (dryRun) {
    const [count, oldest, sizeResult] = await Promise.all([
      prisma.indexedEvent.count({ where }),
      prisma.indexedEvent.findFirst({
        where,
        orderBy: { indexedAt: "asc" },
        select: { indexedAt: true },
      }),
      // #1247: `$queryRaw` with a tagged template (not `$queryRawUnsafe`)
      // — Prisma parameterizes the interpolated value itself, the same
      // protection `$queryRawUnsafe`'s separate `$1` argument already had,
      // but through the typed, non-"unsafe"-named API.
      prisma.$queryRaw<Array<{ total_bytes: bigint }>>(
        Prisma.sql`SELECT COALESCE(SUM(pg_column_size(t.*)), 0) as total_bytes FROM "IndexedEvent" t WHERE t."indexedAt" < ${where.indexedAt.lt}`,
      ),
    ]);
    const totalSizeBytes = Number(sizeResult[0]?.total_bytes ?? 0);
    return {
      wouldDelete: count,
      totalSizeBytes,
      retentionDays,
      oldestEventDate: oldest?.indexedAt.toISOString() ?? "",
    };
  }

  // #1247: only one replica may run the actual delete at a time.
  const lockToken = crypto.randomUUID();
  let lockAcquired = false;
  try {
    const res = await redis.set(
      CLEANUP_LEADER_LOCK_KEY,
      lockToken,
      "PX",
      CLEANUP_LEADER_LOCK_TTL_MS,
      "NX",
    );
    lockAcquired = res === "OK";
  } catch (lockErr) {
    fastify.log.warn(
      { err: lockErr },
      "[Indexer] Failed to acquire cleanup leader lock — skipping this cycle",
    );
    return 0;
  }
  if (!lockAcquired) {
    fastify.log.info(
      "[Indexer] Cleanup already running on another replica — skipping this cycle",
    );
    return 0;
  }

  try {
    // Issue 507: Skip cleanup for entries with active webhook jobs
    const jobs = await webhookQueue.getJobs(
      ["active", "waiting", "delayed"],
      0,
      MAX_CLEANUP_ACTIVE_JOBS_CHECK - 1,
    );
    const activeEventIds = jobs
      .map((j) => (j.data as any)?.event?.id)
      .filter((id) => typeof id === "string");

    if (activeEventIds.length > 0) {
      (where as any).id = { notIn: activeEventIds };
    }

    // IndexedEventWebhookDelivery.indexedEventId has no FK/cascade to
    // IndexedEvent (#1246) — deleted in batches, and before the events
    // themselves, so an interrupted cleanup never leaves a delivery row
    // pointing at an id that's already gone.
    await deleteOrphanedWebhookDeliveriesFor(where);

    const { count } = await prisma.indexedEvent.deleteMany({ where });
    return count;
  } finally {
    await redis
      .eval(RELEASE_POLL_LOCK_SCRIPT, 1, CLEANUP_LEADER_LOCK_KEY, lockToken)
      .catch((releaseErr) => {
        fastify.log.warn(
          { err: releaseErr },
          "[Indexer] Failed to release cleanup leader lock",
        );
      });
  }
}

/** @internal exported for testing only */
export const WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE = 500;

/**
 * Deletes every IndexedEventWebhookDelivery row whose indexedEventId matches
 * an IndexedEvent about to be pruned by `where`, in fixed-size batches so a
 * large retention sweep never issues one unbounded delete.
 *
 * @internal exported for testing only
 */
export async function deleteOrphanedWebhookDeliveriesFor(
  where: Prisma.IndexedEventWhereInput,
): Promise<number> {
  let totalDeleted = 0;
  let skip = 0;
  for (;;) {
    // The matching IndexedEvent rows are not deleted until after this loop
    // finishes, so the underlying set is stable across pages and offset
    // paging here is safe (unlike a scan interleaved with deletes).
    const page = await prisma.indexedEvent.findMany({
      where,
      select: { id: true },
      orderBy: { id: "asc" },
      skip,
      take: WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE,
    });
    if (page.length === 0) break;
    skip += page.length;

    const { count } = await prisma.indexedEventWebhookDelivery.deleteMany({
      where: { indexedEventId: { in: page.map((e) => e.id) } },
    });
    totalDeleted += count;

    if (page.length < WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE) break;
  }
  return totalDeleted;
}

export async function runCleanupJob(data?: {
  dryRun?: boolean;
}): Promise<void> {
  const dryRun = data?.dryRun ?? false;
  try {
    const result = await cleanupOldEvents(dryRun);
    if (dryRun) {
      const dryResult = result as CleanupDryRunResult;
      fastify.log.info(
        {
          wouldDelete: dryResult.wouldDelete,
          totalSizeBytes: dryResult.totalSizeBytes,
          retentionDays: dryResult.retentionDays,
          oldestEventDate: dryResult.oldestEventDate,
          status: "dry-run",
        },
        `[Indexer] Dry-run cleanup: would delete ${dryResult.wouldDelete} events (${dryResult.totalSizeBytes} bytes)`,
      );
    } else {
      const deletedCount = result as number;
      fastify.log.info(
        {
          retentionDays: env.EVENT_RETENTION_DAYS,
          deletedCount,
          status: "success",
        },
        `[Indexer] Event retention cleanup completed. Retention period: ${env.EVENT_RETENTION_DAYS} days. Deleted: ${deletedCount} events. Status: success`,
      );
    }
  } catch (error: any) {
    fastify.log.error(
      {
        retentionDays: env.EVENT_RETENTION_DAYS,
        error: error?.message || error,
        status: "failed",
      },
      `[Indexer] Event retention cleanup failed. Retention period: ${env.EVENT_RETENTION_DAYS} days. Error: ${error}. Status: failed`,
    );
  }
}

let cleanupInterval: NodeJS.Timeout | undefined = undefined;

export function startCleanupScheduler(): void {
  if (env.EVENT_RETENTION_DAYS > 0) {
    // Run once during startup, then every 24 hours.
    // Fire-and-forget: errors are caught and logged inside runCleanupJob().
    void runCleanupJob();
    cleanupInterval = setInterval(
      () => void runCleanupJob(),
      24 * 60 * 60 * 1000,
    );
    // #1247: an un-ref'd timer never keeps the process alive on its own,
    // so a clean shutdown doesn't have to wait a possible 24h for this
    // one to fire (or depend on `stopCleanupScheduler` always being
    // reached) just to let the event loop drain.
    cleanupInterval.unref?.();
  }
}

export function stopCleanupScheduler(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = undefined;
  }
}
// ── Startup ───────────────────────────────────────────────────────────────────

/**
 * Discovers the correct starting ledger for the polling loop (#352).
 *
 * Priority:
 *   1. INDEX_FROM_LEDGER env var (manual override)
 *   2. #1248: persisted poll cursor (resume exactly where the last poll
 *      cycle left off, including across quiet ledger ranges)
 *   3. Latest indexed event ledger + 1 (fallback for no persisted cursor)
 *   4. Network tip - INITIAL_BACKFILL_LEDGERS (fresh deployment)
 *   5. Ledger 1 (RPC failure fallback)
 */
export async function discoverStartLedger(): Promise<number> {
  // 1. Manual override
  if (env.INDEX_FROM_LEDGER) {
    const manual = parseInt(env.INDEX_FROM_LEDGER, 10);
    if (Number.isFinite(manual) && manual >= 1) {
      fastify.log.info(
        { ledger: manual },
        "[Indexer] Starting from manual INDEX_FROM_LEDGER",
      );
      return manual;
    }
    fastify.log.warn(
      { raw: env.INDEX_FROM_LEDGER },
      "[Indexer] Invalid INDEX_FROM_LEDGER — ignoring",
    );
  }

  // 2. #1248: resume from the persisted poll cursor. This tracks how far
  // the poll loop actually scanned, independent of whether any matching
  // event was ever written -- unlike step 3 below (MAX(ledger) in
  // IndexedEvent), which stalls across a quiet range with zero matching
  // events and would otherwise rescan that whole range after a restart.
  try {
    const cursor = await prisma.indexerCursor.findUnique({
      where: { id: "singleton" },
    });
    if (cursor) {
      fastify.log.info(
        { ledger: cursor.lastScannedLedger },
        "[Indexer] Resuming from persisted poll cursor",
      );
      return cursor.lastScannedLedger;
    }
  } catch (err) {
    fastify.log.warn(
      { err: String(err) },
      "[Indexer] Failed to query persisted poll cursor",
    );
  }

  // 3. Resume from latest indexed event (fallback for a deployment with no
  // persisted cursor yet, e.g. its first run after this feature shipped).
  try {
    const latest = await prisma.indexedEvent.findFirst({
      orderBy: { ledger: "desc" },
      select: { ledger: true },
    });
    if (latest) {
      const resumeFrom = latest.ledger + 1;
      fastify.log.info(
        { ledger: resumeFrom, latestIndexed: latest.ledger },
        "[Indexer] Resuming from latest indexed event",
      );
      return resumeFrom;
    }
  } catch (err) {
    fastify.log.warn(
      { err: String(err) },
      "[Indexer] Failed to query latest indexed event",
    );
  }

  // 4. Fresh deployment — start from network tip minus backfill window
  try {
    const tip = await server.getLatestLedger();
    const backfill = env.INITIAL_BACKFILL_LEDGERS;
    const startLedger = Math.max(1, tip.sequence - backfill);
    fastify.log.info(
      { tip: tip.sequence, backfill, startLedger },
      "[Indexer] Fresh deployment — starting from network tip minus backfill",
    );
    return startLedger;
  } catch (err) {
    fastify.log.warn(
      { err: String(err) },
      "[Indexer] Failed to query Stellar RPC for tip — falling back to ledger 1",
    );
  }

  // 5. Fallback
  fastify.log.warn(
    "[Indexer] No indexed events and RPC unavailable — starting from ledger 1",
  );
  return 1;
}

const start = async () => {
  try {
    // #519 — log active feature flags at startup so the deployed flag set is
    // always visible in the service logs.
    logFeatureFlags(fastify.log);

    await runStartupChecks({
      service: "indexer",
      version: SERVICE_VERSION,
      logger: fastify.log,
      checks: [
        {
          name: "prisma",
          fn: () => connectWithRetry(prisma, fastify.log),
          critical: true,
        },
        {
          name: "redis",
          fn: () => waitForRedis(redisHealth, fastify.log),
          critical: true,
        },
      ],
    });

    // #387 — Redis memory monitoring
    startRedisMemoryMonitor(redisHealth, fastify.log);

    // #352 — smart startup ledger discovery
    latestLedgerCursor = await discoverStartLedger();

    await fastify.listen({ port: PORT, host: "0.0.0.0" });
    fastify.log.info("[Indexer] Starting Stellar RPC polling loop...");
    pollEvents();
    startCleanupScheduler();
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;

  fastify.log.info({ signal }, "Shutting down indexer");

  // #751 — force-exit timeout: if the close sequence hangs for >30s,
  // exit hard so the container/orchestrator can reclaim resources.
  const FORCE_EXIT_MS = 30_000;
  const forceExit = setTimeout(() => {
    fastify.log.error("Indexer shutdown timed out — forcing exit");
    process.exit(1);
  }, FORCE_EXIT_MS);
  forceExit.unref?.();

  try {
    // Stop poll/replay loops before closing connections
    stopCleanupScheduler();

    await prisma.$disconnect();
    await replayQueue.close();
    await closeWorkerWithTimeout(
      replayWorker,
      "indexer-replays",
      fastify.log,
      getActiveReplayJob,
    );
    await webhookQueue.close();
    await closeWorkerWithTimeout(
      webhookWorker,
      "indexer-webhooks",
      fastify.log,
      getActiveWebhookJob,
    );
    // #1059 — the shared QueueEvents instance must be closed on shutdown too,
    // otherwise its Redis connection outlives the process teardown sequence.
    await webhookQueueEvents.close();
    await dlqQueue.close();
    await fastify.close();
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));

    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    fastify.log.error(err, "Error during shutdown");
    clearTimeout(forceExit);
    process.exit(1);
  }
};

let shuttingDown = false;

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

if (process.env.NODE_ENV !== "test") {
  start();
}
