import { redactReconcileLog } from './reconcile-redaction.js';
import {
  computeSettlementPayloadHash,
  idempotencyHashKey,
  settlementPayloadHash,
} from './settlement-idempotency.js';
/**
 * Settlement Engine — BettaPay Backend
 *
 * Handles settlement processing with fee deduction and audit trail.
 *
 * Endpoints:
 *   GET  /api/health              — dependency and upstream health probe
 *   GET  /api/settlements         — list settlements (paginated)
 *   POST /api/settlements         — create and process a settlement
 *
 * Precision strategy
 * ──────────────────
 * All monetary arithmetic uses BigNumber.js (ROUND_DOWN, no floating-point).
 * Fee basis points are applied as:
 *   feeAmount  = floor(grossAmount × feeBps / 10 000, asset decimals)
 *   netAmount  = grossAmount − feeAmount
 *
 * All three amounts (grossAmount, feeAmount, netAmount) are stored as
 * decimal strings so the database never loses sub-cent precision for
 * assets like USDC (6 dp) or XLM (7 dp).
 */

import Fastify from 'fastify';
import { z } from 'zod';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import * as promClient from 'prom-client';
import * as crypto from 'crypto';
import { Queue, Worker, UnrecoverableError, type BulkJobOptions, type Job } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import { StrKey } from '@stellar/stellar-sdk';
import {
  executeSorobanSettlement,
  SorobanSettlementError,
  type ExecuteSorobanSettlementParams,
} from '@bettapay/stellar-utils';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import BigNumber from 'bignumber.js';
import { createWebhookQueue, createWebhookWorker } from '@bettapay/webhook-delivery';
import {
  computeSettlementAmounts,
  computeReconciliationDiff,
  SettlementAmountError,
} from './settlement-amounts.js';
import type {
  DiscountTier,
  FeeAuditSnapshot,
  ReconcileDiffResult,
  ReconcileRecordLike,
} from './settlement-amounts.js';
import { buildSettlementWebhookData, resolveSettlementSigningSecret } from './webhook-payload.js';
import {
  buildSettlementIdempotencyKey,
  buildBulkIdempotencyKey,
  buildBulkResponseIdempotencyKey,
  compensateBulkQueueFailure,
} from './settlement-idempotency.js';
import {
  createSettlementWithUniqueGuard,
  updateSettlementWithOptimisticLock,
  transitionSettlementStatus,
  VersionConflictError,
} from './prisma-adapter.js';
import {
  DOMAIN_EVENTS_QUEUE,
  createDomainEventProcessor,
  type MirrorDelegate,
} from './domain-events-consumer.js';
import {
  acquireSemaphore,
  releaseSemaphore,
  startSemaphoreRenewal,
  getActiveCount,
} from './redis-semaphore.js';
import { closeWorkerWithTimeout, trackActiveJob } from './worker-shutdown.js';
import { createShutdownCleanup } from './shutdown-cleanup.js';
import { validateTimeoutConstants } from './timeout-constants.js';
import { getMerchantMaxConcurrency } from './settlement-properties.js';

/**
 * Mask PII fields before writing to reconcile log lines (#905).
 * Replaces merchant identifiers and raw amounts with redacted placeholders so
 * log aggregators never store payment-level PII.
 */
function redactReconcileLog<T extends Record<string, unknown>>(obj: T): T {
  const seen = new WeakMap<object, unknown>();
  const visit = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
    seen.set(value, result);
    if (Array.isArray(value)) {
      for (const item of value) (result as unknown[]).push(visit(item));
    } else {
      for (const [key, child] of Object.entries(value)) {
        const lk = key.toLowerCase();
        if (lk.includes('merchantid') || lk.includes('merchant_id') || lk.includes('accountid')) {
          (result as Record<string, unknown>)[key] = typeof child === 'string' ? `${child.slice(0, 4)}***` : '[REDACTED]';
        } else if (['amount', 'diff', 'gross', 'fee', 'net'].some((token) => lk.includes(token))) {
          (result as Record<string, unknown>)[key] = '[REDACTED]';
        } else {
          (result as Record<string, unknown>)[key] = visit(child);
        }
      }
    }
    return result;
  };
  return visit(obj) as T;
}

import { startSettlementReaper } from './settlement-reaper.js';
import { runSettlementBatching } from './settlement-batch-processor.js';
import {
  validateEnvOrExit,
  CreateSettlementBody,
  BulkSettlementBody,
  registerErrorHandler,
  registerRequestId,
  registerServiceAuth,
  createErrorResponse,
  ErrorCodes,
  FeeRule,
  SettlementListQuery,
  getPrismaLogLevels,
  setupPrismaQueryLogging,
  buildPrismaConnectionUrl,
  connectWithRetry,
  createLoggerOptions,
  registerTracing,
  buildSettlementEngineHealthResponse,
  readServiceVersion,
  createRedisClient,
  waitForRedis,
  startRedisMemoryMonitor,
  startMetricsServer,
  runStartupChecks,
  startPrismaPoolMetricsCollector,
  WebhookHeadersSchema,
  SETTLEMENT_STATUS_TRANSITIONS,
  isValidTransition,
  propagateTracingHeaders,
  auditRouteAuthPolicy,
  installCrashHandlers,
  MerchantCache,
  getCachedMerchant,
} from "@bettapay/validation";
import type { FeeScheduleItem } from "@bettapay/validation";
import type { PaginatedResponse, ApiResponse, Amount } from '@bettapay/shared-types';
import { buildPaginationMeta } from '@bettapay/shared-types';



const env = validateEnvOrExit(process.env);
const PORT = Number(process.env.PORT ?? '3001');
const startTime = Date.now();
const SERVICE_VERSION = readServiceVersion(import.meta.url);

// Validate timeout constants (#495)
validateTimeoutConstants();

const pool = new pg.Pool({
  connectionString: buildPrismaConnectionUrl(env.DATABASE_URL, env.DATABASE_POOL_SIZE, env.DATABASE_POOL_TIMEOUT),
  max: env.DATABASE_POOL_SIZE,
  connectionTimeoutMillis: env.DATABASE_POOL_TIMEOUT * 1000,
});
const adapter = new PrismaPg(pool);
const prismaBase = new PrismaClient({ adapter, log: getPrismaLogLevels() });

// The settlement status state machine lives in @bettapay/validation
// (SETTLEMENT_STATUS_TRANSITIONS) and is the single source of truth shared by
// the api-gateway and this service, so a status added in one place can never
// drift out of sync with the other (#473). Re-exported under the historical
// name for existing importers.
export const SettlementStatusTransitions: Record<string, readonly string[]> =
  SETTLEMENT_STATUS_TRANSITIONS;

export function validateTransition(current: string, next: string) {
  if (current === next) return;
  if (!isValidTransition(SETTLEMENT_STATUS_TRANSITIONS, current, next)) {
    throw new Error(`Invalid status transition from ${current} to ${next}`);
  }
}

// Status transitions are enforced atomically in the UPDATE's WHERE clause by
// transitionSettlementStatus (prisma-adapter.ts), not by a read-then-write hook.
const prisma = prismaBase;

// Merchant cache: avoids repeated DB reads for the same merchant during
// a single settlement creation request (#741).
const merchantCache = new MerchantCache();

type SettlementJobData = {
  id: string;
  merchantId: string;
  grossAmount: string;
  asset: string;
  traceId?: string;
};

type SettlementRecord = NonNullable<Awaited<ReturnType<typeof prisma.settlement.findUnique>>>;

const fastify = Fastify({
  logger: createLoggerOptions({ level: env.LOG_LEVEL }),
  // Explicitly set body limit to 1MB (Fastify's default)
  bodyLimit: 1_048_576,
});

installCrashHandlers(fastify.log);
registerRequestId(fastify);
setupPrismaQueryLogging(prismaBase, fastify.log);
startPrismaPoolMetricsCollector(pool, promClient.register, 10000, fastify.log, promClient);

// Shared Redis client (use createRedisClient factory with connection sharing)
const redisHealthState: import('@bettapay/validation').RedisHealthState = {
  connected: false,
  errors: 0,
  reconnects: 0,
};

const redis = createRedisClient(env.REDIS_URL, fastify.log, {
  shared: true,
  healthState: redisHealthState,
});
merchantCache.attachRedis(redis);

// BullMQ Workers issue blocking commands and must not share the queue's
// ioredis client, which runs with enableOfflineQueue: false and would stall
// during a reconnect. Each Worker gets its own dedicated connection with the
// options BullMQ expects: maxRetriesPerRequest: null and enableReadyCheck:
// false (#1236).
type WorkerRedisConnection = ReturnType<typeof createRedisClient>;
const workerRedisConnections: WorkerRedisConnection[] = [];

function createWorkerRedisConnection(): WorkerRedisConnection {
  const connection = createRedisClient(env.REDIS_URL, fastify.log, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
  workerRedisConnections.push(connection);
  return connection;
}

// Placeholder for settlement reaper stop function (defined during start())
let stopReaper: (() => Promise<void>) | null = null;

fastify.addHook('onClose', async () => {
  // Stop settlement reaper before closing
  if (stopReaper) {
    try {
      await stopReaper();
    } catch (err) {
      fastify.log.error({ err }, 'Error stopping settlement reaper');
    }
  }
  await Promise.all(workerRedisConnections.map((c) => c.quit().catch(() => {})));
  await redis.quit().catch(() => {});
});

fastify.register(cors, {
  origin: env.ALLOWED_ORIGINS
});

fastify.register(helmet, { contentSecurityPolicy: false });

fastify.register(rateLimit, {
  global: true,
  max: 1000,
  timeWindow: 60 * 1000,
  errorResponseBuilder: (_request, context) => ({
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: `Too many requests — rate limit is ${context.max} requests per ${context.after}`,
    },
  }),
});

registerErrorHandler(fastify);
// Distributed tracing: log + propagate x-request-id / x-trace-id (#118).
registerTracing(fastify);
// Inter-service auth: internal endpoints require a valid x-service-token (#117).
registerServiceAuth(fastify, env.INTER_SERVICE_SECRET);
auditRouteAuthPolicy(fastify);

// ── Settlement processing queue ────────────────────────────────────────────────

const settlementQueue = new Queue('settlements', {
  connection: redis,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 },
  },
});
const settlementDLQ = new Queue('settlements-dlq', { connection: redis });

// ── Webhook delivery queue & worker (shared @bettapay/webhook-delivery) ───────
//
// Webhook delivery is now decoupled from the settlement worker: after updating
// the settlement status the worker enqueues a WebhookJobData onto
// 'settlement-webhooks' and returns immediately.  The shared webhookWorker
// handles retries with BullMQ's built-in exponential back-off — no in-process
// sleep loop required.
//
// Migration note: the previous sendWebhookWithRetries had no persistence, so
// there are no in-flight webhook jobs to migrate.  The queue name
// 'settlement-webhooks' is fresh.
const webhookQueue = createWebhookQueue('settlement-webhooks', redis);
const webhookWorker = createWebhookWorker('settlement-webhooks', redis, {
  logger: {
    info: (obj, msg) => fastify.log.info(obj, msg),
    warn: (obj, msg) => fastify.log.warn(obj, msg),
    error: (obj, msg) => fastify.log.error(obj, msg),
  },
  redis,
});
const getActiveWebhookJob = trackActiveJob(webhookWorker);

// ── Metrics ─────────────────────────────────────────────────────────────────
const settlementDelayCounter = new promClient.Counter({
  name: 'settlement_semaphore_delay_total',
  help: 'Total number of settlements delayed due to per-merchant concurrency limit',
  labelNames: ['merchant_id'],
});

// Reconciliation status labels for metrics
const RECONCILIATION_STATUS = {
  UPSTREAM_ERROR: 'upstream_error',
  CLEAN: 'clean',
  DISCREPANCIES_FOUND: 'discrepancies_found',
  ERROR: 'error',
} as const;

// Reconciliation metrics (#490)
const reconciliationRunCounter = new promClient.Counter({
  name: 'settlement_reconciliation_runs_total',
  help: 'Total number of reconciliation runs performed',
  labelNames: ['merchant_id', 'status'],
});

const reconciliationDiscrepancyGauge = new promClient.Gauge({
  name: 'settlement_reconciliation_discrepancies',
  help: 'Current count of settlement discrepancies by type',
  labelNames: ['merchant_id', 'discrepancy_type'],
});

const reconciliationAmountDiffGauge = new promClient.Gauge({
  name: 'settlement_reconciliation_amount_diff',
  help: 'Absolute difference in amounts between local and gateway',
  labelNames: ['merchant_id', 'amount_type'],
});

// Issue #890 — settlement queue depth gauge.
// Uses prom-client's async collect callback so the gauge always reflects the
// live BullMQ waiting+active count at the moment Prometheus scrapes the metric.
const settlementQueueDepthGauge = new promClient.Gauge({
  name: 'settlement_queue_depth',
  help: 'Current number of jobs in the settlement queue (waiting + active)',
  collect() {
    settlementQueue.getJobCounts('waiting', 'active').then((counts) => {
      this.set((counts.waiting ?? 0) + (counts.active ?? 0));
    }).catch(() => {
      // Queue unreachable — leave the gauge at its last value.
    });
  },
});

// Served on its own port (see startMetricsServer below), not on the
// application port — keeps the scrape endpoint unauthenticated without
// exposing it alongside application traffic.
const metricsServer = startMetricsServer({
  appPort: PORT,
  metricsPort: env.METRICS_PORT,
  contentType: promClient.register.contentType,
  getMetrics: () => promClient.register.metrics(),
  log: fastify.log,
  scrapeToken: env.METRICS_SCRAPE_TOKEN,
});

// ── Database & Redis Setup ───────────────────────────────────────────────────────

// ── Monthly volume helper (Redis-cached, 5-min TTL) ─────────────────────────
//
// Used by volume-based fee discounts (#323).  Queries the sum of grossAmount
// for the current calendar month for a given merchant, caching the result in
// Redis for MONTHLY_VOLUME_CACHE_TTL_SECONDS to avoid a DB round-trip on
// every settlement request.
//
// Cache key: `monthlyVol:{merchantId}:{YYYY-MM}`
// On Redis miss or error: falls back to a live DB query; on DB error: returns 0.
const MONTHLY_VOLUME_CACHE_TTL_SECONDS = 300; // 5 minutes

async function getMonthlyVolume(merchantId: string): Promise<number> {
  const now = new Date();
  const yearMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const cacheKey = `monthlyVol:${merchantId}:${yearMonth}`;

  try {
    const cached = await redis.get(cacheKey);
    if (cached !== null) {
      const parsed = parseFloat(cached);
      return isFinite(parsed) ? parsed : 0;
    }
  } catch {
    // Redis unavailable — fall through to DB query
  }

  try {
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const result = await prisma.$queryRaw<[{ sum: string | null }]>`
      SELECT COALESCE(SUM(CAST("grossAmount" AS DECIMAL)), 0)::text AS sum
      FROM "Settlement"
      WHERE "merchantId" = ${merchantId}
        AND "initiatedAt" >= ${monthStart}
        AND "status" IN ('completed', 'pending', 'processing')
    `;
    const volume = parseFloat(result[0]?.sum ?? '0');
    const safeVolume = isFinite(volume) ? volume : 0;

    // Populate cache (best-effort; ignore Redis errors)
    await redis.set(cacheKey, String(safeVolume), 'EX', MONTHLY_VOLUME_CACHE_TTL_SECONDS).catch(() => {});

    return safeVolume;
  } catch {
    return 0;
  }
}

// Custom webhook headers (idempotency keys, auth tokens, etc.) are configured
// per-merchant via PATCH /api/merchants/:id/settings (settings.webhookHeaders,
// see UpdateMerchantSettingsBody) and captured onto the Settlement row at
// creation time — the same lifecycle webhookUrl already follows (#569).
// Re-validate here (rather than trusting the DB blob) since settings is a
// loosely-typed JSON column that could have been written before validation
// existed or hand-edited.
function extractWebhookHeaders(settings: unknown): Record<string, string> | undefined {
  if (settings === null || typeof settings !== 'object') return undefined;
  const raw = (settings as Record<string, unknown>).webhookHeaders;
  const parsed = WebhookHeadersSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

// BullMQ has no per-job timeout option in WorkerOptions, so the configurable
// SETTLEMENT_JOB_TIMEOUT_MS is enforced with a watchdog that races the
// processor. Jobs that exceed the timeout are failed like any other error.
function withJobTimeout<T>(
  processor: (job: Job) => Promise<T>,
  job: Job,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Settlement job timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([processor(job), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export const sorobanExecutor: {
  execute: (params: ExecuteSorobanSettlementParams) => Promise<{ txHash: string }>;
} = {
  execute: executeSorobanSettlement,
};

export const baseSettlementProcessor = async (job: Job): Promise<void> => {
  const settlementId = job.data.id;
  const merchantId = job.data.merchantId;
  const traceId = job.data.traceId;

  const log = traceId
    ? fastify.log.child({ traceId })
    : fastify.log;

  if (job.attemptsMade > 0) {
    log.warn({
      jobId: job.id,
      attempt: job.attemptsMade + 1,
      maxAttempts: 3,
      settlementId,
    }, 'Retrying settlement job');
  }

  // ── Per-merchant concurrency semaphore ──────────────────────────────────────
  const maxRetries = 3;
  const requeueDelayMs = 5000;
  const merchantMaxConcurrency = getMerchantMaxConcurrency(env);
  // The member token this job holds; used to renew and to release exactly its
  // own slot (#487). null until acquired.
  let semaphoreToken: string | null = null;

  log.info({
    jobId: job.id,
    merchantId,
    amount: job.data.grossAmount,
    asset: job.data.asset,
    jobName: job.name,
  }, 'Processing settlement job');

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    semaphoreToken = await acquireSemaphore(redis, merchantId, {
      maxConcurrent: merchantMaxConcurrency,
    });
    if (semaphoreToken) break;

    if (attempt < maxRetries) {
      log.info({
        merchantId,
        settlementId,
        attempt: attempt + 1,
        maxRetries,
      }, 'Settlement delayed: merchant at concurrency limit, re-queuing');

      settlementDelayCounter.inc({ merchant_id: merchantId });

      await settlementQueue.add('process-settlement', job.data, {
        delay: requeueDelayMs,
        priority: job.opts.priority,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2_000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      });
      return;
    }

    log.error({
      merchantId,
      settlementId,
    }, 'Settlement failed: merchant concurrency limit exceeded after max retries');
    throw new Error(`Merchant ${merchantId} at concurrency limit after ${maxRetries} retries`);
  }

  // Keep the slot reserved for as long as this job runs, even past the
  // semaphore TTL — otherwise a slow settlement's slot ages out and a 4th
  // concurrent job for the merchant slips through (#486).
  const renewal = semaphoreToken
    ? startSemaphoreRenewal(redis, merchantId, semaphoreToken, {
        maxConcurrent: merchantMaxConcurrency,
        onLost: () =>
          log.warn({ merchantId, settlementId }, 'Settlement semaphore slot lost mid-job'),
        onError: (err) =>
          log.warn({ err, merchantId, settlementId }, 'Settlement semaphore renewal failed'),
      })
    : undefined;

  try {
    // Transition to processing first
    await transitionSettlementStatus(prisma, settlementId, 'processing');

    // In a real app this interacts with Soroban; here we mark completed.
    const updatedSettlement = await transitionSettlementStatus(prisma, settlementId, 'completed', {
      completedAt: new Date(),
    });

    log.info({ settlementId, txHash }, 'Settlement completed in database');

    if (updatedSettlement.webhookUrl) {
      const eventId = `settlement:${updatedSettlement.id}:completed`;
      const [merchantForWebhook, subscriptionForWebhook] = await Promise.all([
        prisma.merchant.findUnique({ where: { id: updatedSettlement.merchantId } }).catch(() => null),
        typeof prisma.webhookSubscription?.findFirst === 'function'
          ? prisma.webhookSubscription
              .findFirst({
                where: {
                  merchantId: updatedSettlement.merchantId,
                  url: updatedSettlement.webhookUrl,
                },
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const signingSecret = resolveSettlementSigningSecret(
        merchantForWebhook,
        subscriptionForWebhook,
      );
      await webhookQueue.add('deliver', {
        eventId,
        url: updatedSettlement.webhookUrl,
        event: { event: 'settlement.completed', data: buildSettlementWebhookData(updatedSettlement) },
        headers: extractWebhookHeaders({ webhookHeaders: updatedSettlement.webhookHeaders }),
        signingSecret,
        traceId: job.data.traceId,
      });
    }
  } catch (error) {
    log.error({ error, settlementId }, 'Settlement processing failed');

    const updatedSettlement = await transitionSettlementStatus(prisma, settlementId, 'failed', {
      completedAt: new Date(),
    }).catch(() => null);

    if (updatedSettlement?.webhookUrl) {
      // Best-effort enqueue — don't let a queue error mask the original failure.
      const eventId = `settlement:${updatedSettlement.id}:failed`;
      const [merchantForWebhook, subscriptionForWebhook] = await Promise.all([
        prisma.merchant.findUnique({ where: { id: updatedSettlement.merchantId } }).catch(() => null),
        typeof prisma.webhookSubscription?.findFirst === 'function'
          ? prisma.webhookSubscription
              .findFirst({
                where: {
                  merchantId: updatedSettlement.merchantId,
                  url: updatedSettlement.webhookUrl,
                },
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const signingSecret = resolveSettlementSigningSecret(
        merchantForWebhook,
        subscriptionForWebhook,
      );
      await webhookQueue.add('deliver', {
        eventId,
        url: updatedSettlement.webhookUrl,
        traceId: job.data.traceId,
        event: { event: 'settlement.failed', data: buildSettlementWebhookData(updatedSettlement) },
        headers: extractWebhookHeaders({ webhookHeaders: updatedSettlement.webhookHeaders }),
        signingSecret,
      }).catch((err: unknown) => {
        log.error({ err, settlementId }, 'Failed to enqueue failure webhook');
      });
    }

    if (error instanceof SorobanSettlementError && !error.retryable) {
      throw new UnrecoverableError(error.message);
    }

    throw error;
  } finally {
    renewal?.stop();
    if (semaphoreToken) {
      // Release exactly this job's slot; a double-release or a crashed
      // sibling's release can never drop it (#487).
      await releaseSemaphore(redis, merchantId, semaphoreToken).catch(() => {});
    }
  }
};

const worker = new Worker(
  'settlements',
  (job) => withJobTimeout(baseSettlementProcessor, job, env.SETTLEMENT_JOB_TIMEOUT_MS),
  {
    connection: redis,
    concurrency: 5,
  },
);

// Domain events consumer (#770): mirrors payment.created events emitted by
// the gateway. Runs in parallel with the reconcile endpoint; an empty queue
// is an idle poll and a missing mirror table is a guarded no-op.
const domainWorker = new Worker(
  DOMAIN_EVENTS_QUEUE,
  createDomainEventProcessor(
    () => (prisma as unknown as { paymentMirror?: MirrorDelegate }).paymentMirror,
    fastify.log,
  ),
  { connection: redis, concurrency: 10 },
);

const MAX_SETTLEMENT_RETRY_COUNT = 3;

export function assertRetryLimit(retryCount: number, maxRetries = MAX_SETTLEMENT_RETRY_COUNT): void {
  if (retryCount >= maxRetries) {
    throw new Error(`Maximum retry limit (${maxRetries}) exceeded`);
  }
}

/** True when a merchant is suspended or soft-deleted and must not get payouts. */
export function isMerchantBlocked(
  merchant: { status?: string | null; deletedAt?: Date | string | null } | null | undefined,
): boolean {
  return !!merchant && (merchant.status === 'suspended' || merchant.deletedAt != null);
}

async function getSettlementRetryCount(settlementId: string): Promise<number> {
  const visited = new Set<string>();
  let currentId = settlementId;
  let ancestorCount = 0;

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const current = await prisma.settlement.findUnique({
      where: { id: currentId },
      select: { supersededById: true },
    });

    if (!current?.supersededById) break;
    currentId = current.supersededById;
    ancestorCount += 1;
  }

  let descendantCount = 0;
  let activeIds = [settlementId];

  while (activeIds.length > 0) {
    const children = await prisma.settlement.findMany({
      where: { supersededById: { in: activeIds } },
      select: { id: true },
    });

    if (children.length === 0) break;
    descendantCount += children.length;
    activeIds = children.map((child) => child.id);
  }

  return ancestorCount + descendantCount;
}

const getActiveSettlementJob = trackActiveJob(worker);

worker.on('failed', async (job, err) => {
  if (job) {
    const processedOn = job.processedOn ? job.processedOn : undefined;
    const durationMs = processedOn !== undefined ? Date.now() - processedOn : undefined;

    fastify.log.error({
      jobId: job.id,
      settlementId: job.data.id,
      merchantId: job.data.merchantId,
      durationMs,
      attempt: job.attemptsMade,
      error: err.message,
      jobName: job.name,
      queueName: 'settlements',
    }, 'Job failed after all retries, moving to DLQ');

    await settlementDLQ.add(job.name, job.data, {
      jobId: job.id,
      attempts: 1,
    });
  }
});

settlementQueue.on('error', (err) => {
  fastify.log.error({ err: err.message }, 'BullMQ queue connection error');
});
settlementDLQ.on('error', (err) => {
  fastify.log.error({ err: err.message }, 'BullMQ DLQ connection error');
});
worker.on('error', (err) => {
  fastify.log.error({ err: err.message }, 'BullMQ worker connection error');
});
webhookQueue.on('error', (err) => {
  fastify.log.error({ err: err.message }, 'BullMQ webhook queue connection error');
});
webhookWorker.on('error', (err) => {
  fastify.log.error({ err: err.message }, 'BullMQ webhook worker connection error');
});
domainWorker.on('error', (err) => {
  fastify.log.error({ err: err.message }, 'Domain events worker error');
});

fastify.get('/api/health', { config: { rateLimit: false } }, async (_request, reply) => {
  const health = await buildSettlementEngineHealthResponse({
    queryDatabase: () => prisma.$queryRaw`SELECT version() AS "serverVersion"`,
    pingRedis: () => redis.ping(),
    redisHealthState,
    getQueueJobCounts: () => settlementQueue.getJobCounts(),
    getQueueIsPaused: () => settlementQueue.isPaused(),
    startTime,
    service: 'settlement-engine',
    version: SERVICE_VERSION,
  });
  const statusCode = health.status === 'unhealthy' ? 503 : 200;
  return reply.code(statusCode).send(health);
});

fastify.get(
  '/api/settlements',
  { preValidation: [fastify.serviceAuth] },
  async (request, reply): Promise<PaginatedResponse<SettlementRecord>> => {
  const { page, limit, status, from, to, includeDeleted } = SettlementListQuery.parse(request.query ?? {});
  const where: any = {};
  if (status) where.status = status;
  if (from || to) {
    where.initiatedAt = {};
    if (from) where.initiatedAt.gte = new Date(from);
    if (to) where.initiatedAt.lte = new Date(to);
  }
  // Exclude superseded settlements by default (#322)
  if (!includeDeleted) {
    where.supersededById = null;
  }
  const records = await prisma.settlement.findMany({
    where,
    take: limit,
    skip: (page - 1) * limit,
    orderBy: { initiatedAt: 'desc' },
  });
  const total = await prisma.settlement.count({ where });
  return {
    data: records,
    pagination: buildPaginationMeta(page, limit, total)
  };
});

// ============================================================================
// SETTLEMENT RETRY (#322)
// ============================================================================

fastify.post<{ Params: { id: string } }>(
  '/api/settlements/:id/retry',
  { preValidation: [fastify.serviceAuth] },
  async (request, reply) => {
    const { id } = request.params;

    // Fetch the original settlement
    const original = await prisma.settlement.findUnique({
      where: { id },
    });

    if (!original) {
      return reply.code(404).send(createErrorResponse(ErrorCodes.NOT_FOUND, 'Settlement not found'));
    }

    // Only failed settlements can be retried
    if (original.status !== 'failed') {
      return reply.code(422).send(createErrorResponse(
        ErrorCodes.VALIDATION_ERROR,
        'Only failed settlements can be retried',
        { currentStatus: original.status }
      ));
    }

    const retryMerchant = await prisma.merchant.findUnique({ where: { id: original.merchantId } });
    if (isMerchantBlocked(retryMerchant)) {
      return reply.code(403).send(createErrorResponse("MERCHANT_SUSPENDED", 'Merchant is suspended'));
    }

    const totalRetries = await getSettlementRetryCount(id);

    try {
      assertRetryLimit(totalRetries, MAX_SETTLEMENT_RETRY_COUNT);
    } catch (error) {
      return reply.code(409).send(createErrorResponse(
        ErrorCodes.VALIDATION_ERROR,
        (error as Error).message,
        { retryCount: totalRetries }
      ));
    }

    // Clone the settlement
    const newSettlementId = 'set_' + crypto.randomUUID().replace(/-/g, '');
    const traceId = crypto.randomUUID();

    // Create the retry settlement and link the original to it in a single
    // transaction. The parent update uses an optimistic lock so concurrent
    // retries cannot overwrite each other's chain link (#543); if it loses the
    // race, the transaction rolls back and no orphaned settlement row is left
    // behind to be processed.
    let newSettlement: SettlementRecord;
    try {
      newSettlement = await prisma.$transaction(async (tx) => {
        const created = await tx.settlement.create({
          data: {
            id: newSettlementId,
            merchantId: original.merchantId,
            totalAmount: original.totalAmount,
            grossAmount: original.grossAmount,
            feeAmount: original.feeAmount,
            netAmount: original.netAmount,
            feeBps: original.feeBps,
            asset: original.asset,
            status: 'pending',
            webhookUrl: original.webhookUrl,
            webhookHeaders: (original.webhookHeaders ?? undefined) as any,
            feeSnapshot: (original.feeSnapshot ?? undefined) as any,
          },
        });

        await updateSettlementWithOptimisticLock(tx, {
          id,
          expectedVersion: original.version,
          data: { supersededById: newSettlementId },
        });

        return created;
      });
    } catch (err) {
      if (err instanceof VersionConflictError) {
        // Clean up orphaned newSettlement on version conflict (#1028)
        try {
          await prisma.settlement.delete({ where: { id: newSettlementId } });
        } catch (cleanupErr) {
          fastify.log.error({ err: cleanupErr, settlementId: newSettlementId }, 'Failed to clean up orphaned retry settlement');
        }
        return reply.code(409).send(createErrorResponse(
          ErrorCodes.CONCURRENCY_EXCEEDED,
          'Settlement was modified concurrently; please retry',
          { expectedVersion: err.expectedVersion },
        ));
      }
      throw err;
    }

    // Queue the new settlement for processing
    await settlementQueue.add('process-settlement', {
      id: newSettlementId,
      merchantId: newSettlement.merchantId,
      grossAmount: newSettlement.grossAmount,
      asset: newSettlement.asset,
      traceId,
    });

    fastify.log.info({ originalId: id, newId: newSettlementId, retryCount: totalRetries + 1 }, 'Settlement retried');

    return reply.code(201).send({ data: newSettlement });
  }
);

interface ReconcileQuery {
  merchantId?: string;
  from?: string;
  to?: string;
  detail?: string;
}

const RECONCILE_DIFF_CAP = 100;

const COMPARE_FIELDS = [
  'status',
  'grossAmount',
  'feeAmount',
  'netAmount',
  'asset',
  'feeBps',
  'merchantId',
] as const;

// Signs a minimal HS256 JWT using Node's native crypto
export function signHS256(payload: object, secret: string): string {
  const header = { alg: 'HS256', typ: 'JWT' };
  const base64UrlEncode = (obj: object) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');

  const tokenInput = `${base64UrlEncode(header)}.${base64UrlEncode(payload)}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(tokenInput)
    .digest('base64url');

  return `${tokenInput}.${signature}`;
}

export { computeReconciliationDiff, type ReconcileDiffResult, type ReconcileRecordLike };

/**
 * Local Consistency Check for Settlements
 *
 * This endpoint performs internal validation of settlement records to ensure
 * data integrity. It verifies:
 * - Mathematical consistency: grossAmount - feeAmount = netAmount
 * - Fee calculation accuracy: feeAmount matches feeBps applied to grossAmount
 * - Merchant reference validity: all settlements reference existing merchants
 *
 * When `detail=true`, also performs a pairwise comparison of settlement IDs
 * between local (engine) and gateway records, returning per-field mismatches.
 * Capped at 100 diffs; a `truncated` flag indicates if more exist.
 */
fastify.get<{ Querystring: ReconcileQuery }>('/api/settlements/reconcile', { preValidation: [fastify.serviceAuth] }, async (request, reply) => {
  const merchantIdLabel = request.query.merchantId || 'all';
  
  try {
    const { merchantId, from, to } = request.query;
    const detailMode = request.query.detail === 'true';

    const where: Record<string, unknown> = {};
    if (merchantId) {
      where.merchantId = merchantId;
    }
    if (from || to) {
      where.initiatedAt = {};
      if (from) {
        (where.initiatedAt as Record<string, Date>).gte = new Date(from);
      }
      if (to) {
        (where.initiatedAt as Record<string, Date>).lte = new Date(to);
      }
    }

    // Query settlements from local database
    const settlements = await prisma.settlement.findMany({
      where,
      orderBy: { initiatedAt: 'desc' },
    });

    // 2. Fetch api-gateway records via HTTP call
    const gatewayUrl = env.API_GATEWAY_URL ?? process.env.API_GATEWAY_URL ?? 'http://localhost:3000';
    const url = new URL(`${gatewayUrl}/api/settlements`);
    if (merchantId) url.searchParams.append('merchantId', merchantId);
    if (from) url.searchParams.append('from', from);
    if (to) url.searchParams.append('to', to);

    const token = env.INTER_SERVICE_SECRET;

    let gatewayRecords: any[] = [];
    try {
      const response = await fetch(url.toString(), {
        headers: propagateTracingHeaders(request.headers as Record<string, string>, {
          'x-service-token': token,
          'Content-Type': 'application/json',
        }),
        signal: AbortSignal.timeout(env.WRITE_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(`API Gateway returned status ${response.status}`);
      }

      const data = await response.json() as { data: any[] };
      gatewayRecords = data.data;
    } catch (error) {
      fastify.log.error({ error }, 'Failed to fetch settlements from API Gateway');
      reconciliationRunCounter.inc({ merchant_id: merchantIdLabel, status: RECONCILIATION_STATUS.UPSTREAM_ERROR });
      return reply.code(504).send(
        createErrorResponse(ErrorCodes.GATEWAY_TIMEOUT, 'Failed to fetch settlement records from api-gateway'),
      );
    }

    // 3. Diff the two sets by settlement ID and compare records
    const localMap = new Map<string, SettlementRecord>();
    for (const r of settlements) {
      localMap.set(r.id, r);
    }

    const gatewayMap = new Map<string, any>();
    for (const r of gatewayRecords) {
      gatewayMap.set(r.id, r);
    }

    const missing: any[] = []; // In gateway, but missing in local
    const extra: any[] = [];   // In local, but missing in gateway

    // Per-record diff details (only populated when detail=true)
    const diffs: Array<{
      id: string;
      field: string;
      gatewayValue: unknown;
      engineValue: unknown;
    }> = [];

    let localGrossTotal = new BigNumber(0);
    let localFeeTotal = new BigNumber(0);
    let localNetTotal = new BigNumber(0);

    let gatewayGrossTotal = new BigNumber(0);
    let gatewayFeeTotal = new BigNumber(0);
    let gatewayNetTotal = new BigNumber(0);

    const parseBN = (val: unknown): BigNumber => {
      const bn = new BigNumber(val as string ?? 0);
      return bn.isFinite() ? bn : new BigNumber(0);
    };

    const inconsistencies: Array<{
      settlementId: string;
      type: 'amount_mismatch' | 'fee_calculation' | 'missing_merchant';
      details: Record<string, unknown>;
    }> = [];

    let totalGross = new BigNumber(0);
    let totalFee = new BigNumber(0);
    let totalNet = new BigNumber(0);
    let validCount = 0;

    const statusCounts: Record<string, number> = {
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };

    const existingMerchantIds = new Set<string>();
    let merchantCursor: string | undefined;
    for (;;) {
      const merchantPage = await prisma.merchant.findMany({
        where: merchantCursor ? { id: { gt: merchantCursor } } : {},
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 1000,
      });
      if (merchantPage.length === 0) break;

      for (const merchant of merchantPage) {
        existingMerchantIds.add(merchant.id);
      }

      merchantCursor = merchantPage[merchantPage.length - 1].id;
      if (merchantPage.length < 1000) break;
    }

    // Accumulate gateway totals for the summary
    for (const gr of gatewayRecords) {
      gatewayGrossTotal = gatewayGrossTotal.plus(parseBN(gr.grossAmount));
      gatewayFeeTotal = gatewayFeeTotal.plus(parseBN(gr.feeAmount));
      gatewayNetTotal = gatewayNetTotal.plus(parseBN(gr.netAmount));
    }

    // Identify missing (in gateway, not in local) and extra (in local, not in gateway)
    for (const [id] of gatewayMap) {
      if (!localMap.has(id)) {
        missing.push({ id, source: 'gateway' });
      }
    }
    for (const [id] of localMap) {
      if (!gatewayMap.has(id)) {
        extra.push({ id, source: 'engine' });
      }
    }

    for (const settlement of settlements) {
      const gross = parseBN(settlement.grossAmount);
      const fee = parseBN(settlement.feeAmount);
      const net = parseBN(settlement.netAmount);

      totalGross = totalGross.plus(gross);
      totalFee = totalFee.plus(fee);
      totalNet = totalNet.plus(net);

      localGrossTotal = localGrossTotal.plus(gross);
      localFeeTotal = localFeeTotal.plus(fee);
      localNetTotal = localNetTotal.plus(net);

      statusCounts[settlement.status] = (statusCounts[settlement.status] || 0) + 1;

      // Check 1: Verify grossAmount - feeAmount = netAmount
      const expectedNet = gross.minus(fee);
      if (!expectedNet.isEqualTo(net)) {
        inconsistencies.push({
          settlementId: settlement.id,
          type: 'amount_mismatch',
          details: {
            grossAmount: settlement.grossAmount,
            feeAmount: settlement.feeAmount,
            netAmount: settlement.netAmount,
            expectedNet: expectedNet.toString(),
          },
        });
        continue;
      }

      // Check 2: Verify fee calculation matches feeBps
      // feeAmount = floor(grossAmount × feeBps / 10000)
      const expectedFee = gross.times(settlement.feeBps).dividedBy(10000).integerValue(BigNumber.ROUND_DOWN);
      // Allow for minor precision differences (within 1 unit)
      if (expectedFee.minus(fee).abs().isGreaterThan(1)) {
        inconsistencies.push({
          settlementId: settlement.id,
          type: 'fee_calculation',
          details: {
            grossAmount: settlement.grossAmount,
            feeBps: settlement.feeBps,
            actualFee: settlement.feeAmount,
            expectedFee: expectedFee.toString(),
          },
        });
        continue;
      }

      // Check 3: Verify merchant exists
      if (!existingMerchantIds.has(settlement.merchantId)) {
        inconsistencies.push({
          settlementId: settlement.id,
          type: 'missing_merchant',
          details: {
            merchantId: settlement.merchantId,
          },
        });
        continue;
      }
    }

    const { matchedIds, mismatched } = computeReconciliationDiff(settlements, gatewayRecords);
    const matchedCount = matchedIds.size;
    const hasDiscrepancies = missing.length > 0 || extra.length > 0 || mismatched.length > 0;

    // Emit metrics (#490)
    reconciliationRunCounter.inc({
      merchant_id: merchantIdLabel,
      status: hasDiscrepancies ? RECONCILIATION_STATUS.DISCREPANCIES_FOUND : RECONCILIATION_STATUS.CLEAN
    });

    // Update discrepancy gauges
    reconciliationDiscrepancyGauge.set({ merchant_id: merchantIdLabel, discrepancy_type: 'missing' }, missing.length);
    reconciliationDiscrepancyGauge.set({ merchant_id: merchantIdLabel, discrepancy_type: 'extra' }, extra.length);
    reconciliationDiscrepancyGauge.set({ merchant_id: merchantIdLabel, discrepancy_type: 'mismatched' }, mismatched.length);

    // Calculate amount differences
    const grossDiff = localGrossTotal.minus(gatewayGrossTotal).abs();
    const feeDiff = localFeeTotal.minus(gatewayFeeTotal).abs();
    const netDiff = localNetTotal.minus(gatewayNetTotal).abs();

    reconciliationAmountDiffGauge.set({ merchant_id: merchantIdLabel, amount_type: 'gross' }, parseFloat(grossDiff.toString()));
    reconciliationAmountDiffGauge.set({ merchant_id: merchantIdLabel, amount_type: 'fee' }, parseFloat(feeDiff.toString()));
    reconciliationAmountDiffGauge.set({ merchant_id: merchantIdLabel, amount_type: 'net' }, parseFloat(netDiff.toString()));

    // Log discrepancies for alerting (#905: PII fields pass through redactReconcileLog)
    if (hasDiscrepancies) {
      fastify.log.warn(redactReconcileLog({
        merchantId: merchantIdLabel,
        missing: missing.length,
        extra: extra.length,
        mismatched: mismatched.length,
        grossDiff: grossDiff.toString(),
        feeDiff: feeDiff.toString(),
        netDiff: netDiff.toString(),
      }), 'Reconciliation discrepancies detected');
    } else {
      fastify.log.info(redactReconcileLog({
        merchantId: merchantIdLabel,
        matched: matchedCount,
      }), 'Reconciliation completed with no discrepancies');
      validCount++;
    }

    // ── Pairwise field-level diff (detail mode) ──────────────────────────────
    let truncated = false;

    if (detailMode) {
      for (const [id, localRecord] of localMap) {
        const gwRecord = gatewayMap.get(id);
        if (!gwRecord) continue; // missing-in-gateway already captured above

        for (const field of COMPARE_FIELDS) {
          const engineVal = String((localRecord as Record<string, unknown>)[field] ?? '');
          const gwVal = String(gwRecord[field] ?? '');
          if (engineVal !== gwVal) {
            diffs.push({ id, field, gatewayValue: gwVal, engineValue: engineVal });
          }
        }

        if (diffs.length >= RECONCILE_DIFF_CAP) {
          truncated = true;
          break;
        }
      }

      // Also check gateway records not in local (missing = field diff with null engine side)
      if (!truncated) {
        for (const [id, gwRecord] of gatewayMap) {
          if (localMap.has(id)) continue; // already compared above

          for (const field of COMPARE_FIELDS) {
            const gwVal = String(gwRecord[field] ?? '');
            diffs.push({ id, field, gatewayValue: gwVal, engineValue: null });
            if (diffs.length >= RECONCILE_DIFF_CAP) {
              truncated = true;
              break;
            }
          }
          if (truncated) break;
        }
      }

      // Cap at exactly the limit
      diffs.length = Math.min(diffs.length, RECONCILE_DIFF_CAP);
    }

    return {
      summary: {
        total: settlements.length,
        valid: validCount,
        inconsistent: inconsistencies.length,
        missingInEngine: missing.length,
        missingInGateway: extra.length,
        matched: matchedIds.size,
        mismatched: mismatched.length,
      },
      matched: matchedIds.size,
      mismatched: mismatched.length,
      matchedIds: Array.from(matchedIds),
      mismatches: mismatched,
      statusBreakdown: statusCounts,
      totals: {
        gross: totalGross.toString(),
        fee: totalFee.toString(),
        net: totalNet.toString(),
      },
      gatewayTotals: {
        gross: gatewayGrossTotal.toString(),
        fee: gatewayFeeTotal.toString(),
        net: gatewayNetTotal.toString(),
      },
      inconsistencies,
      ...(detailMode ? { diffs, truncated } : {}),
      reconciliationType: 'local_consistency_check',
    };
  } catch (error) {
    fastify.log.error({ error }, 'Reconciliation error');
    reconciliationRunCounter.inc({ merchant_id: merchantIdLabel, status: RECONCILIATION_STATUS.ERROR });
    return reply.code(422).send(
      createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'Reconciliation diff failed', undefined, request.id),
    );
  }
});

// ── Reconciliation Report Endpoint (#490) ──────────────────────────────────────
// Returns a summary of reconciliation status without full detail records.
// Useful for monitoring dashboards and alerts.
fastify.get<{ Querystring: ReconcileQuery }>('/api/settlements/reconcile/report', { preValidation: [fastify.serviceAuth] }, async (request, reply) => {
  const merchantIdLabel = request.query.merchantId || 'all';
  
  try {
    const { merchantId, from, to } = request.query;

    const localWhere: any = {};
    if (merchantId) {
      localWhere.merchantId = merchantId;
    }
    if (from || to) {
      localWhere.initiatedAt = {};
      if (from) {
        localWhere.initiatedAt.gte = new Date(from);
      }
      if (to) {
        localWhere.initiatedAt.lte = new Date(to);
      }
    }

    // 1. Query local settlements, paged by id so memory stays bounded (#711).
    //    The merchant and date-range filters apply unchanged to every page, and
    //    the aggregation below sees exactly the same rows as before.
    const localRecords: SettlementRecord[] = [];
    let sCursor: string | undefined;
    for (;;) {
      const page = await prisma.settlement.findMany({
        where: { ...localWhere, ...(sCursor ? { id: { gt: sCursor } } : {}) },
        orderBy: { id: 'asc' },
        take: 500,
        select: {
          id: true,
          merchantId: true,
          grossAmount: true,
          totalAmount: true,
          feeAmount: true,
          netAmount: true,
          feeBps: true,
          asset: true,
          status: true,
        },
      });
      if (page.length === 0) break;
      localRecords.push(...(page as unknown as SettlementRecord[]));
      sCursor = page[page.length - 1].id;
      if (page.length < 500) break;
    }

    // 2. Fetch api-gateway records via HTTP call
    const gatewayUrl = env.API_GATEWAY_URL ?? process.env.API_GATEWAY_URL ?? 'http://localhost:3000';
    const url = new URL(`${gatewayUrl}/api/settlements`);
    if (merchantId) url.searchParams.append('merchantId', merchantId);
    if (from) url.searchParams.append('from', from);
    if (to) url.searchParams.append('to', to);

    const jwtPayload = {
      sub: 'settlement-engine-reconciler',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    };
    const token = signHS256(jwtPayload, env.JWT_SECRET);

    let gatewayRecords: any[] = [];
    try {
      const response = await fetch(url.toString(), {
        headers: propagateTracingHeaders(request.headers as Record<string, string>, {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        }),
        signal: AbortSignal.timeout(env.WRITE_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(`API Gateway returned status ${response.status}`);
      }

      const data = await response.json() as { data: any[] };
      gatewayRecords = data.data;
    } catch (error) {
      fastify.log.error({ error }, 'Failed to fetch settlements from API Gateway for report');
      return reply.code(504).send(
        createErrorResponse(ErrorCodes.GATEWAY_TIMEOUT, 'Failed to fetch settlement records from api-gateway'),
      );
    }

    // 3. Compute summary statistics
    const localIds = new Set(localRecords.map(r => r.id));
    const gatewayIds = new Set(gatewayRecords.map(r => r.id));

    const missingCount = gatewayRecords.filter(r => !localIds.has(r.id)).length;
    const extraCount = localRecords.filter(r => !gatewayIds.has(r.id)).length;

    const lineItemDiscrepancies: Array<{
      id: string;
      type: 'missing' | 'extra' | 'mismatched';
      fields: Array<{ field: string; local: unknown; gateway: unknown }>;
    }> = [
      ...gatewayRecords
        .filter(r => !localIds.has(r.id))
        .map(r => ({ id: r.id, type: 'missing' as const, fields: [] })),
      ...localRecords
        .filter(r => !gatewayIds.has(r.id))
        .map(r => ({ id: r.id, type: 'extra' as const, fields: [] })),
    ];

    let mismatchedCount = 0;
    const matchedIds = [...localIds].filter(id => gatewayIds.has(id));
    
    const localMap = new Map(localRecords.map(r => [r.id, r]));
    const gatewayMap = new Map(gatewayRecords.map(r => [r.id, r]));

    for (const id of matchedIds) {
      const localRec = localMap.get(id)!;
      const gatewayRec = gatewayMap.get(id);
      
      const fieldsToCompare = ['merchantId', 'totalAmount', 'grossAmount', 'feeAmount', 'netAmount', 'feeBps', 'asset', 'status'];
      const fields = fieldsToCompare.filter(field => {
        const localVal = String((localRec as any)[field] ?? '');
        const gatewayVal = String(gatewayRec[field] ?? '');
        return localVal !== gatewayVal;
      }).map(field => ({
        field,
        local: (localRec as any)[field] ?? null,
        gateway: gatewayRec[field] ?? null,
      }));

      if (fields.length > 0) {
        mismatchedCount++;
        lineItemDiscrepancies.push({ id, type: 'mismatched', fields });
      }
    }

    const matchedCount = matchedIds.length - mismatchedCount;

    // Calculate totals
    const parseBN = (val: any) => {
      const bn = new BigNumber(val ?? 0);
      return bn.isFinite() ? bn : new BigNumber(0);
    };

    let localGrossTotal = new BigNumber(0);
    let localFeeTotal = new BigNumber(0);
    let localNetTotal = new BigNumber(0);

    for (const r of localRecords) {
      localGrossTotal = localGrossTotal.plus(parseBN(r.grossAmount || r.totalAmount));
      localFeeTotal = localFeeTotal.plus(parseBN(r.feeAmount));
      localNetTotal = localNetTotal.plus(parseBN(r.netAmount));
    }

    let gatewayGrossTotal = new BigNumber(0);
    let gatewayFeeTotal = new BigNumber(0);
    let gatewayNetTotal = new BigNumber(0);

    for (const r of gatewayRecords) {
      gatewayGrossTotal = gatewayGrossTotal.plus(parseBN(r.grossAmount || r.totalAmount));
      gatewayFeeTotal = gatewayFeeTotal.plus(parseBN(r.feeAmount));
      gatewayNetTotal = gatewayNetTotal.plus(parseBN(r.netAmount));
    }

    const grossDiff = localGrossTotal.minus(gatewayGrossTotal);
    const feeDiff = localFeeTotal.minus(gatewayFeeTotal);
    const netDiff = localNetTotal.minus(gatewayNetTotal);

    const hasDiscrepancies = missingCount > 0 || extraCount > 0 || mismatchedCount > 0;
    const hasAmountDifferences = !grossDiff.isZero() || !feeDiff.isZero() || !netDiff.isZero();

    return {
      timestamp: new Date().toISOString(),
      merchantId: merchantId || null,
      period: {
        from: from || null,
        to: to || null,
      },
      status: hasDiscrepancies ? 'discrepancies_found' : 'clean',
      summary: {
        totalLocal: localRecords.length,
        totalGateway: gatewayRecords.length,
        matched: matchedCount,
        missing: missingCount,
        extra: extraCount,
        mismatched: mismatchedCount,
      },
      amounts: {
        local: {
          gross: localGrossTotal.toString(),
          fee: localFeeTotal.toString(),
          net: localNetTotal.toString(),
        },
        gateway: {
          gross: gatewayGrossTotal.toString(),
          fee: gatewayFeeTotal.toString(),
          net: gatewayNetTotal.toString(),
        },
        differences: {
          gross: grossDiff.toString(),
          fee: feeDiff.toString(),
          net: netDiff.toString(),
        },
      },
      lineItemDiscrepancies,
      alerts: hasDiscrepancies || hasAmountDifferences ? [
        ...(missingCount > 0 ? [`${missingCount} settlement(s) in gateway but missing in local database`] : []),
        ...(extraCount > 0 ? [`${extraCount} settlement(s) in local database but missing in gateway`] : []),
        ...(mismatchedCount > 0 ? [`${mismatchedCount} settlement(s) with field mismatches`] : []),
        ...(!grossDiff.isZero() ? [`Gross amount difference: ${grossDiff.toString()}`] : []),
        ...(!feeDiff.isZero() ? [`Fee amount difference: ${feeDiff.toString()}`] : []),
        ...(!netDiff.isZero() ? [`Net amount difference: ${netDiff.toString()}`] : []),
      ] : [],
    };
  } catch (error) {
    fastify.log.error({ error }, 'Reconciliation report error');
    return reply.code(500).send(
      createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to generate reconciliation report'),
    );
  }
});

fastify.post<{ Body: z.infer<typeof CreateSettlementBody> }>(
  '/api/settlements',
  {
    preValidation: [fastify.serviceAuth],
    config: {
      rateLimit: {
        max: 60,
        timeWindow: 60 * 1000,
      },
    },
  },
  async (request, reply) => {
    const d = CreateSettlementBody.parse(request.body);

    if (!d.amount || !d.asset) {
      return reply.code(400).send(createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'amount and asset are required'));
    }

    // Validate that the amount is positive without floating-point conversion
    const grossBN = new BigNumber(d.amount);
    if (!grossBN.isFinite() || grossBN.isLessThanOrEqualTo(0)) {
      return reply.code(400).send(createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'amount must be > 0'));
    }

    const merchant = await getCachedMerchant(
      d.merchantId,
      merchantCache,
      (id) => prisma.merchant.findUnique({ where: { id } }),
    );

    // ── Pre-validation ──────────────────────────────────────────────────────
    if (!merchant) {
      return reply.code(404).send(createErrorResponse(ErrorCodes.NOT_FOUND, 'Merchant not found'));
    }
    if (isMerchantBlocked(merchant)) {
      return reply.code(403).send(createErrorResponse("MERCHANT_SUSPENDED", 'Merchant is suspended'));
    }
    if ((merchant as { status?: string }).status === 'suspended' || merchant.kycStatus === 'rejected') {
      return reply.code(403).send(createErrorResponse("MERCHANT_SUSPENDED", 'Merchant is suspended'));
    }

    const parsedFeeRule = FeeRule.passthrough().safeParse(merchant.settings);
    if (!parsedFeeRule.success) {
      return reply.code(422).send(createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'Merchant has no fee configuration'));
    }

    // Optional daily volume limit check
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const volumeResult = await prisma.$queryRaw<[{ sum: string | null }]>`
      SELECT COALESCE(SUM(CAST("totalAmount" AS DECIMAL)), 0)::text as sum
      FROM "Settlement"
      WHERE "merchantId" = ${d.merchantId}
      AND "initiatedAt" >= ${todayStart}
    `;
    const currentDailyTotal = volumeResult?.[0]?.sum ? parseFloat(volumeResult[0].sum) : 0;
    const requestAmount = parseFloat(d.amount);
    const dailyLimit = env.DAILY_SETTLEMENT_VOLUME_LIMIT;
    if (currentDailyTotal + requestAmount > dailyLimit) {
      return reply.code(429).send(createErrorResponse(
        ErrorCodes.RATE_LIMITED,
        'Daily settlement volume limit exceeded',
        { current: currentDailyTotal, requested: requestAmount, limit: dailyLimit },
      ));
    }

    let feeBps = parsedFeeRule.data.feeBps;
    const settings = parsedFeeRule.data as Record<string, unknown>;
    const maxFeeBps = settings.maxFeeBps as number | undefined;
    const maxFeeThreshold = settings.maxFeeThreshold as string | undefined;
    const webhookUrl = parsedFeeRule.success ? (parsedFeeRule.data as Record<string, unknown>).webhookUrl as string ?? null : null;
    const webhookHeaders = parsedFeeRule.success ? extractWebhookHeaders(parsedFeeRule.data) : undefined;

    // Fetch monthly volume for volume-based fee discount (#323).
    // Redis-cached with a 5-min TTL; falls back to DB query on cache miss.
    const monthlyVolume = await getMonthlyVolume(d.merchantId);
    const discountTiers: DiscountTier[] = env.FEE_DISCOUNT_TIERS ?? [];

    let computeResult;
    try {
      computeResult = computeSettlementAmounts(
        d.amount as Amount,
        feeBps,
        monthlyVolume,
        discountTiers,
        d.asset,
        { maxFeeBps, maxFeeThreshold },
      );
    } catch (error) {
      if (error instanceof SettlementAmountError) {
        return reply.code(422).send(createErrorResponse(ErrorCodes.VALIDATION_ERROR, error.message));
      }
      throw error;
    }
    const { grossAmount, feeAmount, netAmount, feeSnapshot } = computeResult;

    if (feeSnapshot.discountApplied > 0) {
      fastify.log.info({
        merchantId: d.merchantId,
        monthlyVolume,
        baseBps: feeBps,
        effectiveBps: feeSnapshot.feeBpsApplied,
        discountBps: feeSnapshot.discountApplied,
      }, '[Settlement] Volume-based fee discount applied');
    }

    const rawIdempotencyKey = request.headers['idempotency-key'];
    const idempotencyKey = Array.isArray(rawIdempotencyKey) ? rawIdempotencyKey[0] : rawIdempotencyKey;
    const scopedIdempotencyKey = idempotencyKey
      ? buildSettlementIdempotencyKey(d.merchantId, idempotencyKey)
      : undefined;

    const settlementId = 'set_' + crypto.randomUUID().replace(/-/g, '');

    const payloadHash = idempotencyKey
      ? computeSettlementPayloadHash({ merchantId: d.merchantId, amount: d.amount, asset: d.asset })
      : null;
    const payloadMismatch = () =>
      reply.code(409).send(createErrorResponse(
        'IDEMPOTENCY_PAYLOAD_MISMATCH',
        'Idempotency-Key was already used with different request parameters',
      ));

    if (idempotencyKey && payloadHash) {
      let claimed: string | null = null;
      try {
        claimed = await redis.set(`idempotency:${idempotencyKey}`, settlementId, 'EX', 86400, 'NX');
        if (claimed !== null) {
          // Store the canonical payload hash alongside the idempotency record.
          await redis.set(idempotencyHashKey(idempotencyKey), payloadHash, 'EX', 86400).catch(() => undefined);
        }
      } catch {
        // Redis unavailable — fall through to DB @unique constraint
      }

      if (claimed === null) {
        // Another request atomically claimed this idempotency key first
        const existingId = await redis.get(scopedIdempotencyKey).catch(() => null);
        if (existingId) {
          const existingSettlement = await prisma.settlement.findUnique({
            where: { id: existingId },
          });
          if (existingSettlement) {
            // Prefer the stored hash; fall back to the persisted settlement
            // when it is missing (e.g. Redis evicted it).
            const storedHash = await redis.get(idempotencyHashKey(idempotencyKey)).catch(() => null);
            const originalHash = storedHash ?? settlementPayloadHash(existingSettlement);
            if (originalHash !== payloadHash) return payloadMismatch();
            return reply.code(200).send({ data: existingSettlement });
          }
        }
      }
    }

    const settlement = await createSettlementWithUniqueGuard(prisma, {
      id: settlementId,
      merchantId: d.merchantId,
      totalAmount: grossAmount,
      grossAmount,
      feeAmount,
      netAmount,
      feeBps,
      asset: d.asset,
      status: 'pending',
      webhookUrl,
      webhookHeaders: webhookHeaders as any,
      feeSnapshot: feeSnapshot as any,
      idempotencyKey: scopedIdempotencyKey,
      idempotencyKeyExpiresAt: scopedIdempotencyKey ? new Date(Date.now() + 86400_000) : undefined,
    });

    // The DB unique guard returned a pre-existing settlement for this key
    // (Redis was unavailable or lost the claim): verify it is a true replay.
    if (idempotencyKey && payloadHash && settlement.id !== settlementId) {
      if (settlementPayloadHash(settlement) !== payloadHash) return payloadMismatch();
      return reply.code(200).send({ data: settlement });
    }

    const traceId = (request as unknown as { traceId?: string }).traceId;

    const jobData: SettlementJobData = {
      id: settlement.id,
      merchantId: settlement.merchantId,
      grossAmount: settlement.grossAmount,
      asset: settlement.asset,
      traceId,
    };

    await settlementQueue.add('process-settlement', jobData);

    return reply.code(201).send({ data: settlement });
});

fastify.post<{ Body: z.infer<typeof BulkSettlementBody> }>(
  '/api/settlements/bulk',
  {
    preValidation: [fastify.serviceAuth],
    config: {
      rateLimit: {
        max: 30,
        timeWindow: 60 * 1000,
      },
    },
  },
  async (request, reply) => {
    const d = BulkSettlementBody.parse(request.body);

    const rawIdempotencyKey = request.headers['idempotency-key'];
    const idempotencyKey = Array.isArray(rawIdempotencyKey) ? rawIdempotencyKey[0] : rawIdempotencyKey;
    const bulkIdempotencyKey = idempotencyKey
      ? buildBulkIdempotencyKey(d.merchantId, idempotencyKey)
      : null;
    const bulkResponseKey = idempotencyKey
      ? buildBulkResponseIdempotencyKey(d.merchantId, idempotencyKey)
      : null;
    const payloadHash = idempotencyKey ? crypto.createHash('sha256').update(JSON.stringify(d)).digest('hex') : null;

    // True once THIS request holds the idempotency lock, so a 4xx rejection can
    // release it and let the caller retry the corrected request immediately.
    let idempotencyLockHeld = false;
    const rejectBulk = async (statusCode: number, payload: unknown) => {
      if (idempotencyKey && idempotencyLockHeld) {
        idempotencyLockHeld = false;
        await redis.del(`idempotency:bulk:${idempotencyKey}`).catch((err) => {
          request.log.error({ err }, 'Redis error releasing bulk idempotency lock');
        });
      }
      return reply.code(statusCode).send(payload);
    };

    if (idempotencyKey && payloadHash) {
      try {
        const claimed = await redis.set(`idempotency:bulk:${idempotencyKey}`, payloadHash, 'EX', 86400, 'NX');
        idempotencyLockHeld = claimed !== null;
        if (claimed === null) {
          const existingHash = await redis.get(bulkIdempotencyKey);
          if (existingHash && existingHash !== payloadHash) {
            return reply.code(409).send(createErrorResponse('IDEMPOTENCY_PAYLOAD_MISMATCH', 'Idempotency key already used with a different payload'));
          }

          const existingResponse = await redis.get(bulkResponseKey);
          if (existingResponse) {
            return reply.code(200).send(JSON.parse(existingResponse));
          }
          // If still processing, just fall through or return 409
          return reply.code(409).send(createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'Bulk settlement for this idempotency key is currently processing'));
        }
      } catch (err) {
        request.log.error({ err }, 'Redis error during bulk idempotency check');
      }
    }

    if (d.settlements.length === 0) {
      return rejectBulk(400, createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'Batch must contain at least one settlement'));
    }

    if (d.settlements.length > 100) {
      return rejectBulk(400, createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'Batch size exceeds maximum limit of 100 settlements'));
    }

    const merchant = await getCachedMerchant(
      d.merchantId,
      merchantCache,
      (id) => prisma.merchant.findUnique({ where: { id } }),
    );
    if (!merchant) {
      return rejectBulk(404, createErrorResponse(ErrorCodes.NOT_FOUND, 'Merchant not found'));
    }
    if (isMerchantBlocked(merchant)) {
      return rejectBulk(403, createErrorResponse("MERCHANT_SUSPENDED", 'Merchant is suspended'));
    }
    if (merchant.kycStatus === 'rejected') {
      return rejectBulk(403, createErrorResponse("MERCHANT_SUSPENDED", 'Merchant is suspended'));
    }

    const settings = merchant.settings as {
      webhookUrl?: string;
      minSettlementAmount?: string;
      maxSettlementAmount?: string;
      dailySettlementLimit?: string;
      feeSchedules?: FeeScheduleItem[];
    } | null | undefined;

    const parsedFeeRule = FeeRule.passthrough().safeParse(merchant?.settings);
    const feeBps = parsedFeeRule.success ? parsedFeeRule.data.feeBps : env.FEES_DEFAULT_BPS;
    const settings_data = parsedFeeRule.success ? (parsedFeeRule.data as Record<string, unknown>) : {};
    const maxFeeBps = settings_data.maxFeeBps as number | undefined;
    const maxFeeThreshold = settings_data.maxFeeThreshold as string | undefined;
    const webhookUrl = settings_data.webhookUrl as string ?? null;
    const webhookHeaders = extractWebhookHeaders(settings_data);

    // Fetch monthly volume for volume-based fee discount (#323).
    const monthlyVolume = await getMonthlyVolume(d.merchantId);
    const discountTiers: DiscountTier[] = env.FEE_DISCOUNT_TIERS ?? [];

    // Fetch current daily total
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const aggregateResult = await prisma.$queryRaw<[{ sum: string | null }]>`
      SELECT COALESCE(SUM(CAST("totalAmount" AS DECIMAL)), 0)::text as sum
      FROM "Settlement"
      WHERE "merchantId" = ${d.merchantId}
      AND "initiatedAt" >= ${todayStart}
    `;

    // Exact decimal math for limit checks — floats lose precision on large or
    // high-scale amounts (e.g. 0.1 + 0.2, 7-decimal Stellar amounts).
    const currentDailyTotal = new BigNumber(aggregateResult?.[0]?.sum ?? 0);

    let runningBatchTotal = new BigNumber(0);
    const validItems: Array<{ amount: string; asset: string; id: string; grossAmount: string; feeAmount: string; netAmount: string; feeBps: number; feeSnapshot: FeeAuditSnapshot }> = [];
    const errors: Array<{ index: number; reason: string }> = [];

    for (let i = 0; i < d.settlements.length; i++) {
      const item = d.settlements[i];
      const amount = new BigNumber(item.amount);

      if (!amount.isFinite() || amount.isLessThanOrEqualTo(0)) {
        errors.push({ index: i, reason: 'amount must be greater than zero' });
        continue;
      }

      // Check min/max amount limits
      if (settings?.minSettlementAmount) {
        const minAmount = new BigNumber(settings.minSettlementAmount);
        if (amount.isLessThan(minAmount)) {
          errors.push({
            index: i,
            reason: `Settlement amount ${item.amount} is below minimum ${settings.minSettlementAmount}`
          });
          continue;
        }
      }

      if (settings?.maxSettlementAmount) {
        const maxAmount = new BigNumber(settings.maxSettlementAmount);
        if (amount.isGreaterThan(maxAmount)) {
          errors.push({
            index: i,
            reason: `Settlement amount ${item.amount} exceeds maximum ${settings.maxSettlementAmount}`
          });
          continue;
        }
      }

      // Check daily settlement limits
      if (settings?.dailySettlementLimit) {
        const dailyLimit = new BigNumber(settings.dailySettlementLimit);
        const projectedTotal = currentDailyTotal.plus(runningBatchTotal).plus(amount);
        if (projectedTotal.isGreaterThan(dailyLimit)) {
          errors.push({
            index: i,
            reason: `Daily settlement limit exceeded. Current: ${currentDailyTotal.plus(runningBatchTotal).toFixed()}, Requested: ${amount.toFixed()}, Limit: ${settings.dailySettlementLimit}`
          });
          continue;
        }
      }

      let itemResult;
      try {
        itemResult = computeSettlementAmounts(
          item.amount as Amount,
          feeBps,
          monthlyVolume,
          discountTiers,
          item.asset,
          { maxFeeBps, maxFeeThreshold },
        );
      } catch (error) {
        if (error instanceof SettlementAmountError) {
          errors.push({ index: i, reason: error.message });
          continue;
        }
        throw error;
      }
      const { grossAmount, feeAmount, netAmount, feeSnapshot } = itemResult;
      const settlementId = 'set_' + crypto.randomUUID().replace(/-/g, '');

      validItems.push({
        id: settlementId,
        amount: item.amount,
        asset: item.asset,
        grossAmount,
        feeAmount,
        netAmount,
        feeBps: feeSnapshot.feeBpsApplied,
        feeSnapshot,
      });
      runningBatchTotal = runningBatchTotal.plus(amount);
    }

    const batchId = 'batch_' + crypto.randomUUID().replace(/-/g, '');

    if (validItems.length > 0) {
      await prisma.$transaction(async (tx) => {
        // Settlement.batchId is a FK to SettlementBatch (#1096), so the batch
        // row must exist before its settlements are created.
        const assets = new Set(validItems.map((item) => item.asset));
        await tx.settlementBatch.create({
          data: {
            id: batchId,
            asset: assets.size === 1 ? validItems[0].asset : 'MIXED',
            totalCount: validItems.length,
            totalGross: validItems.reduce((sum, item) => sum.plus(item.grossAmount), new BigNumber(0)).toFixed(),
            totalFees: validItems.reduce((sum, item) => sum.plus(item.feeAmount), new BigNumber(0)).toFixed(),
            totalNet: validItems.reduce((sum, item) => sum.plus(item.netAmount), new BigNumber(0)).toFixed(),
          },
        });
        for (const item of validItems) {
          await createSettlementWithUniqueGuard(tx, {
            id: item.id,
            merchantId: d.merchantId,
            totalAmount: item.grossAmount,
            grossAmount: item.grossAmount,
            feeAmount: item.feeAmount,
            netAmount: item.netAmount,
            feeBps: item.feeBps,
            asset: item.asset,
            status: 'pending',
            webhookUrl,
            webhookHeaders: webhookHeaders as any,
            feeSnapshot: item.feeSnapshot as any,
            batchId,
          });
        }
      });

    await prisma.$transaction(async (tx) => {
      for (const item of validItems) {
        await createSettlementWithUniqueGuard(tx, {
          id: item.id,
          merchantId: d.merchantId,
          totalAmount: item.grossAmount,
          grossAmount: item.grossAmount,
          feeAmount: item.feeAmount,
          netAmount: item.netAmount,
          feeBps: item.feeBps,
          asset: item.asset,
          status: 'pending',
          webhookUrl,
          webhookHeaders: webhookHeaders as any,
          batchId,
        });
      }
    });

    // Enqueue one job per created settlement in a single round trip (#714).
    // If addBulk fails, compensate by deleting the orphaned DB rows and
    // releasing the idempotency lock so the caller can safely retry (#1231).
    const jobs: { name: string; data: SettlementJobData; opts: BulkJobOptions }[] =
      validItems.map((item) => ({
        name: 'process-settlement',
        data: {
          id: item.id,
          merchantId: d.merchantId,
          grossAmount: item.grossAmount,
          asset: item.asset,
        },
        opts: {} as BulkJobOptions,
      }));
    try {
      await settlementQueue.addBulk(jobs);
    } catch (err) {
      request.log.error(
        { err, count: jobs.length, batchId },
        'Failed to enqueue bulk settlement jobs — compensating orphaned settlements',
      );
      await compensateBulkQueueFailure({
        prisma,
        settlementIds: validItems.map((item) => item.id),
        redis,
        merchantId: d.merchantId,
        idempotencyKey,
      }).catch((compErr) => {
        request.log.error({ err: compErr, batchId }, 'Bulk compensation cleanup failed');
      });
      return reply.code(503).send(
        createErrorResponse(
          'SERVICE_UNAVAILABLE',
          'Failed to enqueue bulk settlement jobs',
        ),
      );
    }

    const responsePayload = {
      data: {
        batchId,
        total: d.settlements.length,
        created: validItems.length,
        errors,
      },
    };

    if (bulkResponseKey) {
      await redis.set(bulkResponseKey, JSON.stringify(responsePayload), 'EX', 86400).catch(err => {
        request.log.error({ err }, 'Redis error saving bulk idempotency response');
      });
    }

    return reply.code(201).send(responsePayload);
  }
);

// Batch ids are generated as `batch_<32 hex chars>`; accept only a bounded
// `batch_` + [A-Za-z0-9_] token so malformed identifiers never reach the DB.
const BatchIdParam = z.string().regex(/^batch_[A-Za-z0-9_]{1,64}$/);

fastify.get<{ Params: { batchId: string } }>(
  '/api/settlements/batch/:batchId/status',
  {
    preValidation: [fastify.serviceAuth],
    config: {
      rateLimit: {
        max: 60,
        timeWindow: 60 * 1000,
      },
    },
  },
  async (request, reply) => {
    const parsedBatchId = BatchIdParam.safeParse(request.params.batchId);
    if (!parsedBatchId.success) {
      return reply.code(400).send(createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'Invalid batchId format'));
    }
    const batchId = parsedBatchId.data;

    const settlements = await prisma.settlement.findMany({
      where: { batchId },
    });

    if (settlements.length === 0) {
      return reply.code(404).send(createErrorResponse(ErrorCodes.NOT_FOUND, `Batch ${batchId} not found`));
    }

    const total = settlements.length;
    let pending = 0;
    let processing = 0;
    let completed = 0;
    let failed = 0;
    let superseded = 0;

    for (const s of settlements) {
      // A settlement replaced by a retry is reported under `superseded` only,
      // so its stale status (typically `failed`) doesn't skew the batch counts.
      if (s.supersededById != null) superseded++;
      else if (s.status === 'pending') pending++;
      else if (s.status === 'processing') processing++;
      else if (s.status === 'completed') completed++;
      else if (s.status === 'failed') failed++;
    }

    // Overall status is judged against the settlements that are still live.
    const active = total - superseded;
    let overallStatus = 'processing';
    if (active > 0) {
      if (completed === active) overallStatus = 'completed';
      else if (failed === active) overallStatus = 'failed';
      else if (pending === active) overallStatus = 'pending';
    }

    return {
      data: {
        batchId,
        total,
        pending,
        processing,
        completed,
        failed,
        superseded,
        status: overallStatus,
      },
    };
  }
);

// ============================================================================
// SETTLEMENT BATCHING JOB (#320)
// ============================================================================

// BullMQ repeatable job that runs every BATCH_INTERVAL_SECONDS to batch
// pending settlements by asset.  Supports:
//   - Catch-up: if a window was missed (e.g. worker was down), pending
//     settlements from the missed window are batched on the next run.
//   - Volume threshold: assets whose gross total exceeds
//     BATCH_VOLUME_THRESHOLD are batched even when count < BATCH_MIN_COUNT.
//   - Late-batch metric: a prom-client counter is incremented when the
//     time since the last successful batch exceeds BATCH_INTERVAL_SECONDS.

const batchQueue = new Queue('settlement-batching', {
  connection: redis,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 100,
  },
});

// Track the last successful batch run for late-batch detection
let lastBatchCompletedAt: number = Date.now();

const lateBatchCounter = new promClient.Counter({
  name: 'settlement_batch_late_total',
  help: 'Total number of settlement batches that ran late (missed the expected interval)',
  labelNames: ['asset'],
});

const batchWorker = new Worker(
  'settlement-batching',
  async (job) => {
    const traceId = job.data.traceId || crypto.randomUUID();
    const batchStartTime = Date.now();
    fastify.log.info({ traceId }, 'Starting settlement batching job');

    try {
      const result = await runSettlementBatching(
        prisma,
        {
          intervalMs: env.BATCH_INTERVAL_SECONDS * 1000,
          minCount: env.BATCH_MIN_COUNT,
          volumeThreshold: env.BATCH_VOLUME_THRESHOLD,
          maxBatchSize: env.BATCH_MAX_SIZE,
          redis,
        },
        lastBatchCompletedAt,
        fastify.log,
        batchStartTime,
        traceId,
      );

      // Emit late-batch metric if we missed the interval
      if (result.late) {
        for (const asset of result.assets) {
          lateBatchCounter.inc({ asset });
        }
      }

      lastBatchCompletedAt = batchStartTime;
      fastify.log.info({ traceId, batchedCount: result.batched }, 'Settlement batching job completed');
      return { batched: result.batched };
    } catch (error) {
      fastify.log.error({ traceId, error }, 'Settlement batching job failed');
      throw error;
    }
  },
  { connection: createWorkerRedisConnection(), concurrency: 1 }
);

batchWorker.on('completed', (job) => {
  fastify.log.info({ jobId: job.id }, 'Batching job completed');
});

batchWorker.on('failed', (job, err) => {
  fastify.log.error({ jobId: job?.id, error: err }, 'Batching job failed');
});



// ============================================================================
// GRACEFUL SHUTDOWN
// ============================================================================

let isShuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  // Prevent multiple shutdown attempts
  if (isShuttingDown) {
    fastify.log.warn({ signal }, 'Shutdown already in progress, ignoring duplicate signal');
    return;
  }

  isShuttingDown = true;
  fastify.log.info({ signal }, 'Received shutdown signal, starting graceful shutdown');

  // Set a timeout to force exit if shutdown hangs
  const forceExitTimeout = setTimeout(() => {
    fastify.log.error('Graceful shutdown timed out after 30 seconds, forcing exit');
    process.exit(1);
  }, 30000);

  try {
    if (stopReaper) {
      await stopReaper();
    }

    // 1. Close Fastify server (stops accepting new connections)
    fastify.log.info('Closing Fastify server...');
    await fastify.close();
    fastify.log.info('Fastify server closed');

    // 1b. Close the metrics server
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));

    // 2-4. Reaper, BullMQ workers/queues and Redis are closed by the onClose
    //      hook above; this is a memoized no-op safety net if it was skipped.
    await closeBackgroundResources();

    // 5. Disconnect Prisma
    fastify.log.info('Disconnecting Prisma...');
    await prisma.$disconnect();
    fastify.log.info('Prisma disconnected');

    // Clear the force exit timeout
    clearTimeout(forceExitTimeout);

    fastify.log.info({ signal }, 'Graceful shutdown completed successfully');
    process.exit(0);
  } catch (error) {
    fastify.log.error({ error, signal }, 'Error during graceful shutdown');
    clearTimeout(forceExitTimeout);
    process.exit(1);
  }
}

// Register shutdown handlers for SIGTERM and SIGINT
process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

// ============================================================================
// STARTUP
// ============================================================================

const start = async () => {
  try {
    await runStartupChecks({
      service: 'settlement-engine',
      version: SERVICE_VERSION,
      logger: fastify.log,
      checks: [
        {
          name: 'prisma',
          fn: () => connectWithRetry(prisma, fastify.log),
          critical: true,
        },
        {
          name: 'redis',
          fn: () => waitForRedis(redis, fastify.log),
          critical: true,
        },
        {
          name: 'bullmq',
          fn: async () => {
            const counts = await settlementQueue.getJobCounts();
            fastify.log.info({ counts }, 'BullMQ queue reachable');
          },
          critical: false,
        },
      ],
    });

    // #387 — Redis memory monitoring
    startRedisMemoryMonitor(redis, fastify.log);

    await fastify.listen({ port: PORT, host: '0.0.0.0' });

    // Start settlement reaper (#496) to recover stuck processing settlements
    stopReaper = startSettlementReaper(prisma, settlementQueue, fastify.log);

    // Schedule the batching job to run every BATCH_INTERVAL_SECONDS (#320)
    await batchQueue.add(
      'batch-pending-settlements',
      { traceId: crypto.randomUUID() },
      {
        repeat: {
          every: env.BATCH_INTERVAL_SECONDS * 1000,
        },
      }
    );

    fastify.log.info({ port: PORT }, 'Settlement Engine started successfully');
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

export { fastify, prisma, redis, settlementQueue };

/**
 * Test-only teardown: closes every module-scope resource (Fastify, metrics
 * server, BullMQ workers/queues, Redis, Prisma/pg pool) so tape processes
 * exit instead of hanging on open handles. Never calls process.exit —
 * unlike gracefulShutdown above, which is for the real server process.
 */
export async function closeTestResources(): Promise<void> {
  const step = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
    await Promise.race([
      fn().catch((err) => {
        fastify.log.warn({ err, step: name }, 'test teardown step failed');
      }),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          fastify.log.warn({ step: name }, 'test teardown step timed out, continuing');
          resolve();
        }, 5000),
      ),
    ]);
  };
  await step('fastify', () => fastify.close());
  await step('metrics', () => new Promise<void>((resolve) => metricsServer.close(() => resolve())));
  await step('worker', () => worker.close());
  await step('batchWorker', () => batchWorker.close());
  await step('webhookWorker', () => webhookWorker.close());
  await step('domainWorker', () => domainWorker.close());
  await step('settlementQueue', () => settlementQueue.close());
  await step('settlementDLQ', () => settlementDLQ.close());
  await step('batchQueue', () => batchQueue.close());
  await step('webhookQueue', () => webhookQueue.close());
  await step('workerRedisConnections', () =>
    Promise.all(workerRedisConnections.map((c) => c.quit().catch(() => {}))),
  );
  await step('redis', () => redis.quit());
  redis.disconnect();
  await step('prisma', () => prisma.$disconnect());
  await step('pool', () => pool.end());
}

const isDirectRun = 
  !process.argv[1] || 
  process.argv[1].endsWith('index.ts') || 
  process.argv[1].endsWith('index.js') ||
  process.argv[1].endsWith('dist/index.js');

if (isDirectRun && process.env.NODE_ENV !== 'test') {
  start();
}
