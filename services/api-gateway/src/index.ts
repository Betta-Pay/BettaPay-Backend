/**
 * API Gateway — BettaPay Backend
 *
 * Unified REST entry point for the BettaPay platform.
 * Handles merchant registration, payment sessions, and settlement requests.
 *
 * Endpoints:
 *   GET    /api/health               — liveness and dependency probe
 *   GET    /api/health/all           — aggregated health across all services
 *   POST   /api/merchants            — register merchant (protected)
 *   GET    /api/merchants/:id        — fetch merchant (protected)
 *   DELETE /api/merchants/:id        — soft-delete merchant (protected)
 *   POST   /api/merchants/:id/restore — restore soft-deleted merchant (protected)
 *   POST   /api/merchants/:id/suspend  — suspend merchant (service-auth, #317)
 *   POST   /api/merchants/:id/unsuspend — unsuspend merchant (service-auth, #317)
 *   PATCH  /api/merchants/:id/settings — update merchant fee rules / settings (protected)
 *   POST   /api/payments             — initiate payment session (protected)
 *   GET    /api/payments             — list payments, merchant-scoped (protected, #553)
 *   GET    /api/payments/:id         — fetch payment session
 *   GET    /api/payments/:id/events  — ordered on-chain events for one payment (owner/admin)
 *   PATCH  /api/payments/:id/status  — transition payment status (protected)
 *   POST   /api/settlements          — trigger settlement (protected)
 *   GET    /api/deployments          — Soroban contract addresses (testnet, ETag-aware)
 *   GET    /api/rates                — proxy to FX engine (timeout-aware)
 *   GET    /api/currencies           — proxy to FX engine (timeout-aware)
 *   GET    /api/quote                — proxy to FX engine (timeout-aware)
 */

import Fastify, {
  type FastifyBaseLogger,
  type FastifyRequest,
  type FastifyReply,
} from "fastify";
import cors from "@fastify/cors";
import fastifyJwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import compression from "@fastify/compress";
import crypto from "crypto";
import zlib from "zlib";
import { Transform } from "stream";
import { z } from "zod";
import {
  validateEnvOrExit,
  type Env,
  getPrismaLogLevels,
  setupPrismaQueryLogging,
  buildPrismaConnectionUrl,
  applyReadReplicas,
  connectWithRetry,
  registerRequestId,
  createLoggerOptions,
  registerTracing,
  createRedisClient,
  waitForRedis,
  runStartupChecks,
  startRedisMemoryMonitor,
  startMetricsServer,
  logFeatureFlags,
  startPrismaPoolMetricsCollector,
  encryptField,
  decryptField,
  encryptSensitiveFields,
  decryptSensitiveFields,
  createValidationContext,
  auditRouteAuthPolicy,
  installCrashHandlers,
  GoogleAuthBody,
  withIdempotency,
} from "@bettapay/validation";
import * as promClient from "prom-client";
import {
  resolveRateLimitIdentity,
  buildRateLimitKey,
  buildIpRateLimitKey,
  needsNestedIpLimit,
  rateLimitIdentityOf,
  type RateLimitRequestLike,
} from "./rate-limit-key.js";
import { checkDownstreamReadiness } from "./downstream-readiness.js";
import { createFxClient } from "./clients/fx-client.js";
import {
  createIndexerClient,
  type IndexerClient,
} from "./clients/indexer-client.js";
import { UpstreamReadTimeoutError } from "./upstream-fetch.js";
import {
  WalletChallengeStore,
  WALLET_CHALLENGE_TTL_MS,
} from "./wallet-challenge-store.js";
import {
  createSettlementClient,
  SettlementEngineUnavailableError,
} from "./clients/settlement-client.js";
import {
  CreateMerchantBody,
  CreatePaymentBody,
  StellarAddressSchema,
  AMOUNT_PRECISION_ERROR,
  CreateSettlementBody,
  CreateSupportedAssetBody,
  UpdateSupportedAssetBody,
  UpdatePaymentStatusBody,
  UpdateSettlementStatusBody,
  createUpdateMerchantSettingsBody,
  UpdateMerchantNameBody,
  WalletVerifyBody,
  AuthIpScoreQuery,
  SettlementListQuery,
  PaymentListQuery,
  PAYMENTS_MAX_PAGE_SIZE,
  PAYMENTS_DEFAULT_PAGE_SIZE,
  PaginationQuery,
  BulkCancelPaymentsBody,
  UpdateMerchantKycBody,
  PAYMENT_STATUS_TRANSITIONS,
  SETTLEMENT_STATUS_TRANSITIONS,
  isValidTransition,
  createErrorResponse,
  ErrorCodes,
  registerErrorHandler,
  registerServiceAuth,
  createAdminApiKeyAuth,
  createAuditLogger,
  getClientIp,
  parseTrustedProxyCount,
  timingSafeStrEqual,
  clearSharedRedisClients,
  type AuditLogRequestLike,
} from "@bettapay/validation";
import type { Merchant } from "@prisma/client";
import type { ApiResponse, PaginatedResponse } from "@bettapay/shared-types";
import { buildPaginationMeta } from "@bettapay/shared-types";
import { PrismaClient, Prisma } from "@prisma/client";
import pg from "pg";
import helmet from "@fastify/helmet";
import { PrismaPg } from "@prisma/adapter-pg";
import { fetchUpstream, UpstreamTimeoutError } from "./upstream-fetch.js";
import {
  CONNECTION_TIMEOUT_MS,
  GATEWAY_TIMEOUT_CONFIG,
  REQUEST_TIMEOUT_MS,
} from "./timeout-config.js";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { OAuth2Client } from "google-auth-library";
import { registerGatewayHealthRoutes } from "./health.js";
import {
  startAbandonedPaymentsCron,
  stopAbandonedPaymentsCron,
} from "./abandoned-payments-cron.js";
import {
  startIdempotencyKeyCleanupCron,
  stopIdempotencyKeyCleanupCron,
} from "./idempotency-key-cleanup-cron.js";
import {
  createWebhookQueue,
  createWebhookWorker,
  type WebhookJobData,
} from "@bettapay/webhook-delivery";
import { Queue } from "bullmq";
import swagger from "@fastify/swagger";
import { readServiceVersion } from "@bettapay/validation";
import { MerchantCache, getCachedMerchant } from "@bettapay/validation";

const googleOAuthClient = new OAuth2Client();

declare module "fastify" {
  export interface FastifyInstance {
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
  }
}

// Set by the auth rejection paths so the onResponse audit hook (#665) can
// persist a queryable row for every authentication failure. Modelled as an
// intersection rather than a FastifyRequest augmentation: Fastify's request
// interface is generic, and merging a non-generic declaration into it is an
// error.
type AuthFailureMarkedRequest = FastifyRequest & { authFailed?: boolean };
type ConcurrencyAcquiredRequest = FastifyRequest & {
  __concurrencyAcquired?: boolean;
};

// #913 — payments listing bounds, named here so the route and its OpenAPI
// schema cannot drift from the validation schema in @bettapay/validation.
const PAYMENT_LIST_MAX_PAGE_SIZE = PAYMENTS_MAX_PAGE_SIZE;
const PAYMENT_LIST_DEFAULT_PAGE_SIZE = PAYMENTS_DEFAULT_PAGE_SIZE;

function isIso8601Date(value: string): boolean {
  const datePart = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return false;
  const parsedDate = new Date(`${datePart}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime())) return false;
  if (parsedDate.toISOString().slice(0, 10) !== datePart) return false;
  return (
    value === datePart ||
    (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) &&
      !Number.isNaN(Date.parse(value)))
  );
}

const AuditLogQuery = PaginationQuery.extend({
  entityType: z.string().optional(),
  action: z.string().optional(),
  startDate: z
    .string()
    .refine(isIso8601Date, "Invalid ISO-8601 date")
    .optional(),
  endDate: z
    .string()
    .refine(isIso8601Date, "Invalid ISO-8601 date")
    .optional(),
}).refine(
  ({ startDate, endDate }) =>
    !startDate || !endDate || Date.parse(startDate) <= Date.parse(endDate),
  { message: "startDate must not be after endDate" },
);

// OpenAPI/querystring schema for GET /api/payments. Kept as one object so the
// route validator, the swagger document and the docs endpoint cannot drift.
export const PAYMENT_LIST_QUERY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    merchantId: {
      type: "string",
      description:
        "Filter to one merchant. Honoured only for service-auth admin callers; JWT callers are always scoped to their own merchant.",
    },
    page: { type: "integer", minimum: 1, default: 1 },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: PAYMENT_LIST_MAX_PAGE_SIZE,
      default: PAYMENT_LIST_DEFAULT_PAGE_SIZE,
      description: `Page size. Maximum ${PAYMENT_LIST_MAX_PAGE_SIZE}; default ${PAYMENT_LIST_DEFAULT_PAGE_SIZE}.`,
    },
    status: {
      type: "string",
      enum: ["initiated", "completed", "failed", "cancelled"],
    },
    from: {
      type: "string",
      format: "date-time",
      description:
        "Inclusive lower bound on createdAt (ISO-8601, interpreted as UTC).",
    },
    to: {
      type: "string",
      format: "date-time",
      description:
        "Inclusive upper bound on createdAt (ISO-8601, interpreted as UTC).",
    },
    includeEvents: {
      type: "boolean",
      default: false,
      description: "Batch on-chain event enrichment for the page.",
    },
    eventPage: {
      type: "integer",
      minimum: 1,
      default: 1,
      description: "Event pagination page (used when includeEvents=true). Requires includeEvents.",
    },
    eventLimit: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      default: 10,
      description: "Event pagination page size (used when includeEvents=true). Maximum 100; default 10.",
    },
    includeDeleted: {
      type: "boolean",
      default: false,
      description:
        "Admin-only (service-auth) flag. When true, payments belonging to soft-deleted merchants are included. A merchant JWT caller is rejected with 403.",
    },
  },
} as const;

const PAYMENT_LIST_OPENAPI_PATH = {
  get: {
    summary: "List payments",
    description:
      "Lists payments with a bounded page size. By default soft-deleted (deleted-merchant) payments are excluded. Service-auth admin callers may pass includeDeleted=true to include them; merchant JWT callers may not.",
    parameters: Object.entries(PAYMENT_LIST_QUERY_SCHEMA.properties).map(
      ([name, schema]) => ({
        name,
        in: "query",
        required: false,
        schema,
        description: (schema as { description?: string }).description,
      }),
    ),
    responses: {
      "200": { description: "Paginated payments" },
      "400": { description: "Invalid query parameters" },
      "401": { description: "Authentication required" },
      "403": { description: "includeDeleted requested by a non-admin caller" },
    },
  },
};

export const IDEMPOTENCY_KEY_MAX_LEN = 255;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const IDEMPOTENCY_TTL_SECONDS = IDEMPOTENCY_TTL_MS / 1000;

// #1259: payment-creation counterpart to settlement-engine's
// computeSettlementPayloadHash — hashes the request fields that define a
// payment, so the same Idempotency-Key reused with different parameters is
// a 409 instead of a silent replay of an unrelated payment.
function buildPaymentIdempotencyKey(merchantId: string, idempotencyKey: string): string {
  return `${merchantId}:${idempotencyKey}`;
}

function computePaymentPayloadHash(fields: {
  merchantId: string;
  payerId?: string | null;
  amount: string;
  asset: string;
  reference?: string | null;
  convertTo?: string | null;
}): string {
  const canonical = JSON.stringify([
    fields.merchantId,
    fields.payerId ?? null,
    fields.amount,
    fields.asset,
    fields.reference ?? null,
    fields.convertTo ?? null,
  ]);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/** Redis key holding the canonical payload hash for a payment idempotency key. */
function paymentIdempotencyHashKey(scopedKey: string): string {
  return `idempotency:hash:${scopedKey}`;
}
// Bulk-cancel summaries share the existing Redis idempotency store. The key is
// deliberately namespaced so it cannot collide with payment/settlement keys.
const BULK_CANCEL_IDEMPOTENCY_KEY_PREFIX = "idempotency:bulk-cancel:";
const BULK_CANCEL_LOCK_PREFIX = "lock:bulk-cancel:";
const BULK_CANCEL_LOCK_TTL_MS = 30_000;

/** Lua script for atomic lock release — only deletes if the stored value matches. */
const BULK_CANCEL_RELEASE_LOCK_SCRIPT = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

// Caps decompressed request bodies. Fastify's own bodyLimit only sees the
// compressed (on-the-wire) byte count, so a small gzip payload can otherwise
// decompress to many times its transmitted size before bodyLimit ever applies.
const MAX_DECOMPRESSED_BODY_BYTES = 1_048_576;

class DecompressedSizeLimitError extends Error {
  statusCode = 413;
  code = "DECOMPRESSED_BODY_TOO_LARGE";
  constructor() {
    super("Decompressed request body exceeds the maximum allowed size");
  }
}

class InvalidGzipStreamError extends Error {
  statusCode = 400;
  code = "INVALID_GZIP_STREAM";
  constructor() {
    super("Request body is not a valid gzip stream");
  }
}

// Wraps a gunzip stream with a byte counter so an oversized decompressed
// payload is rejected (413) before it is buffered into memory, and any
// decompression failure surfaces as a 400 rather than a hung connection.
function createLimitedGunzipStream(maxBytes: number): {
  input: zlib.Gunzip;
  output: Transform;
} {
  const gunzip = zlib.createGunzip();
  let received = 0;

  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(new DecompressedSizeLimitError());
        return;
      }
      callback(null, chunk);
    },
  });

  gunzip.on("error", () => {
    limiter.destroy(new InvalidGzipStreamError());
  });

  gunzip.pipe(limiter);

  return { input: gunzip, output: limiter };
}

export class IdempotencyKeyValidationError extends Error {
  statusCode = 400;
  code = ErrorCodes.VALIDATION_ERROR;

  constructor(message: string) {
    super(message);
    this.name = "IdempotencyKeyValidationError";
  }
}

export function readIdempotencyKey(
  request: FastifyRequest | { headers: Record<string, unknown>; raw?: { rawHeaders?: string[] } },
): string | null {
  const raw = request.headers["idempotency-key"];
  if (raw === undefined || raw === null || raw === "") return null;
  if (Array.isArray(raw)) {
    throw new IdempotencyKeyValidationError(
      "Idempotency-Key header must be a single string, multiple values are not allowed",
    );
  }
  if (typeof raw !== "string") {
    throw new IdempotencyKeyValidationError(
      "Idempotency-Key header must be a single string, multiple values are not allowed",
    );
  }
  // When duplicate headers are received in HTTP/1.1, Node joins them with commas.
  // Also check rawHeaders if available on the underlying HTTP request.
  const rawHeaders = (request as any).raw?.rawHeaders;
  if (Array.isArray(rawHeaders)) {
    let count = 0;
    for (let i = 0; i < rawHeaders.length; i += 2) {
      if (rawHeaders[i].toLowerCase() === "idempotency-key") {
        count++;
        if (count > 1) {
          throw new IdempotencyKeyValidationError(
            "Idempotency-Key header must be a single string, multiple values are not allowed",
          );
        }
      }
    }
  }
  if (raw.includes(",")) {
    throw new IdempotencyKeyValidationError(
      "Idempotency-Key header must be a single string, multiple values are not allowed",
    );
  }
  const key = raw.trim();
  if (!key) return null;
  if (key.length > IDEMPOTENCY_KEY_MAX_LEN) {
    throw new IdempotencyKeyValidationError(
      `Idempotency-Key must not exceed ${IDEMPOTENCY_KEY_MAX_LEN} characters`,
    );
  }
  return key;
}

// ── Conditional requests (#918) ──────────────────────────────────────────────
// Deployment metadata is derived from process environment variables, so it
// cannot change while the process is running. Hashing the exact serialized
// response lets clients revalidate it with If-None-Match instead of
// re-downloading the whole payload on every dashboard load.
export function computeDeploymentsEtag(serializedPayload: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(serializedPayload)
    .digest("base64url");
  return `W/"${digest}"`;
}

/** Weak comparison for If-None-Match, accepting a comma-separated tag list. */
export function isEtagMatch(
  ifNoneMatch: string | string[] | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatch) return false;
  const header = Array.isArray(ifNoneMatch)
    ? ifNoneMatch.join(",")
    : ifNoneMatch;
  const normalized = etag.replace(/^W\//, "");
  return header
    .split(",")
    .map((candidate) => candidate.trim())
    .some(
      (candidate) =>
        candidate === "*" || candidate.replace(/^W\//, "") === normalized,
    );
}

export interface DeploymentsResponsePayload {
  data: {
    network: string;
    contracts: { name: string; contractId: string; explorerUrl: string | null }[];
    updatedAt: string;
  };
}

/**
 * Builds the public deployment-descriptor response. `updatedAt` is supplied by
 * the caller so a process can snapshot the descriptor once and serve a stable
 * representation (and ETag) for its whole lifetime.
 */
export function buildDeploymentsResponse(input: {
  networkPassphrase: string;
  settlementContractId: string;
  governanceContractId: string;
  updatedAt?: string;
}): DeploymentsResponsePayload {
  // #761, #978 — explorer links must follow the configured network via exact
  // passphrase matching, and omit or guard explorerUrl when contract IDs are empty
  // or on custom networks.
  let explorerContractBase: string | null = null;
  if (input.networkPassphrase === Networks.PUBLIC) {
    explorerContractBase = "https://stellar.expert/explorer/public/contract";
  } else if (input.networkPassphrase === Networks.TESTNET) {
    explorerContractBase = "https://lab.stellar.org/r/testnet/contract";
  }

  const getExplorerUrl = (contractId: string | null | undefined): string | null => {
    const trimmed = contractId?.trim();
    if (!trimmed || !explorerContractBase) return null;
    return `${explorerContractBase}/${trimmed}`;
  };

  return {
    data: {
      network: input.networkPassphrase,
      contracts: [
        {
          name: "Settlement contract",
          contractId: input.settlementContractId,
          explorerUrl: getExplorerUrl(input.settlementContractId),
        },
        {
          name: "Governance contract",
          contractId: input.governanceContractId,
          explorerUrl: getExplorerUrl(input.governanceContractId),
        },
      ],
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    },
  };
}

// ── Payment event helpers (#916) ─────────────────────────────────────────────
// Indexer payloads have varied slightly across event versions, so accept the
// documented envelope (`payload.payment.id`) as well as the flatter shapes
// emitted by older deployments. Topics are also checked because some events
// carry the payment id there rather than in the decoded body.
export interface PaymentEventLike {
  id?: string;
  ledger: number;
  indexedAt: string;
  topics?: string[];
  decodedPayload?: unknown;
}

export function eventBelongsToPayment(
  event: PaymentEventLike,
  paymentId: string,
): boolean {
  const payload = event.decodedPayload as any;
  const candidates = [
    payload?.payload?.payment?.id,
    payload?.payload?.paymentId,
    payload?.payment?.id,
    payload?.paymentId,
    payload?.payment_id,
  ];
  if (
    candidates.some(
      (candidate) => typeof candidate === "string" && candidate === paymentId,
    )
  ) {
    return true;
  }
  return Boolean(event.topics?.includes(paymentId));
}

/** Deterministic order: ledger ascending, then indexed timestamp, then id. */
export function comparePaymentEvents(
  a: PaymentEventLike,
  b: PaymentEventLike,
): number {
  if (a.ledger !== b.ledger) return a.ledger - b.ledger;
  const at = Date.parse(a.indexedAt);
  const bt = Date.parse(b.indexedAt);
  if (at !== bt) return at - bt;
  return String(a.id ?? "").localeCompare(String(b.id ?? ""));
}

// ── Route contracts ──────────────────────────────────────────────────────────
// Exported so the tests can assert the published OpenAPI contract for routes
// whose schemas are declared here rather than inline.
const ETAG_HEADER_DOC = {
  description:
    "Weak entity tag derived from the serialized deployments payload. Send " +
    "this value as If-None-Match to receive 304 Not Modified when the " +
    "deployment metadata has not changed.",
  schema: { type: "string" },
};

export const deploymentsRouteSchema = {
  description:
    "Soroban contract addresses for the configured network. Supports " +
    "conditional requests: the ETag header identifies the current " +
    "deployments payload and a matching If-None-Match returns 304 with " +
    "an empty body.",
  response: {
    200: {
      description: "Current deployment metadata.",
      headers: {
        ETag: ETAG_HEADER_DOC,
      },
    },
    304: {
      description:
        "The caller's If-None-Match matched the current ETag; the body " +
        "is empty.",
      headers: {
        ETag: ETAG_HEADER_DOC,
      },
    },
  },
};

export const paymentsListRouteSchema = {
  description:
    "List payments, merchant-scoped and paginated. The optional `from` " +
    "and `to` bounds filter on `createdAt`; both boundaries are " +
    "inclusive (createdAt >= from and createdAt <= to) and interpreted " +
    "as UTC instants. `from` must not be after `to`.",
  querystring: PAYMENT_LIST_QUERY_SCHEMA,
};

export const paymentEventsRouteSchema = {
  description:
    "Return the indexed on-chain events for a single payment, ordered " +
    "deterministically by ledger sequence, then indexed timestamp, then " +
    "event id. Only the owning merchant or an admin may read them; other " +
    "callers receive 404 so the endpoint does not reveal whether a " +
    "payment id exists. When the indexer is unavailable the response is a " +
    "structured 503 with Retry-After — never a fabricated empty trail.",
  params: {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", description: "Payment id." },
    },
  },
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      page: {
        type: "integer",
        minimum: 1,
        description: "Page number forwarded to the indexer.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Page size forwarded to the indexer. Maximum 100.",
      },
      cursor: {
        type: "string",
        description: "Opaque cursor forwarded to the indexer.",
      },
    },
  },
};

// Derive isProduction via the shared createValidationContext utility so
// env-based branching is consistent with the rest of the validation layer
// (cors.ts, webhookSchema.ts) rather than being duplicated ad-hoc here.
const { isProduction } = createValidationContext();

const env = validateEnvOrExit(process.env, undefined, "api-gateway");
const updateMerchantSettingsBody = createUpdateMerchantSettingsBody(env.NODE_ENV);
const PORT = Number(process.env.PORT ?? "3000");
const startTime = Date.now();
const SERVICE_VERSION = readServiceVersion(import.meta.url);

// #889 — HTTP request duration histogram. Every response (including aborted
// and rejected ones) is observed once with method, route, and status_code
// labels so latency percentiles are available in Prometheus.
const httpRequestDurationHistogram = new promClient.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds, labelled by method, route, and status code.",
  labelNames: ["method", "route", "status_code"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});

// --- Request lifecycle timeouts ---------------------------------------------

const CLIENT_TIMEOUT_HEADER = "x-client-timeout-ms";

// REQUEST_TIMEOUT_MS bounds how long a single request may run. If a handler
// (e.g. a slow DB query or a hung upstream service) exceeds it, the per-request
// hook below replies 408 Request Timeout so the client connection is released
// instead of being held open and exhausting the connection pool.
//
// CONNECTION_TIMEOUT_MS is the socket-level backstop (set 1s higher). It closes
// any connection the request timeout did not already finish.
//
// IMPORTANT: keep both values BELOW any upstream load balancer / reverse proxy
// idle timeout (commonly 60s) so this gateway returns a clean 408 rather than
// the load balancer cutting the connection first.
// --- App Factory & Configuration Options ------------------------------------
export interface AppOptions {
  prisma?: PrismaClient;
  merchantCache?: MerchantCache;
  indexerClient?: ReturnType<typeof createIndexerClient>;
  settlementClient?: ReturnType<typeof createSettlementClient>;
  fxClient?: ReturnType<typeof createFxClient>;
  redis?: ReturnType<typeof createRedisClient>;
  domainEventsQueue?: Queue | { add: (...args: any[]) => Promise<any> };
  logger?: any;
  fetchImpl?: typeof fetch;
  interServiceSecret?: string | string[];
}

export interface MerchantJwtPayload {
  merchantId?: string;
  ownerId?: string;
  jti?: string;
  iat?: number;
  exp?: number;
}

let defaultPrisma: PrismaClient | null = null;
let sharedPgPool: pg.Pool | null = null;
export function getDefaultPrisma(): PrismaClient {
  if (!defaultPrisma) {
    sharedPgPool = new pg.Pool({
      connectionString: buildPrismaConnectionUrl(
        env.DATABASE_URL,
        env.DATABASE_POOL_SIZE,
        env.DATABASE_POOL_TIMEOUT,
      ),
      max: env.DATABASE_POOL_SIZE,
      connectionTimeoutMillis: env.DATABASE_POOL_TIMEOUT * 1000,
    });
    const adapter = new PrismaPg(sharedPgPool);
    defaultPrisma = applyReadReplicas(
      new PrismaClient({ adapter, log: getPrismaLogLevels() }),
      env.DATABASE_READ_REPLICA_URL,
    );
    startPrismaPoolMetricsCollector(
      sharedPgPool,
      promClient.register,
      10000,
      undefined,
      promClient,
    );
  }
  return defaultPrisma;
}

// Merchant cache: avoids repeated DB reads for the same merchant during
// a single payment creation request (#740).
export const merchantCache = new MerchantCache();

// Set by buildApp() when it creates the app's Redis client — shutdown()/start()
// (defined after buildApp, at module scope) need it but don't have their own
// handle on the instance buildApp created internally.
let sharedRedis: ReturnType<typeof createRedisClient> | null = null;

// --- Response logging hooks -------------------------------------------------
const SENSITIVE_FIELDS = new Set([
  "token",
  "secret",
  "secretHash",
  "password",
  "privateKey",
  "secretKey",
]);
const CONTROL_CHARS_EXCEPT_NEWLINES_AND_TABS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function sanitizeString(value: string): string {
  return value
    .trim()
    .replace(CONTROL_CHARS_EXCEPT_NEWLINES_AND_TABS, "")
    .normalize("NFC");
}

export function sanitizeInput(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return sanitizeString(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeInput(item, seen));
  }

  if (value && typeof value === "object") {
    if (seen.has(value)) return value;
    seen.add(value);

    const record = value as Record<string, unknown>;
    for (const [key, nestedValue] of Object.entries(record)) {
      record[key] = sanitizeInput(nestedValue, seen);
    }
  }

  return value;
}

export const QUERY_PARAM_CONTROL_CHARS_REGEX =
  /[\u0000-\u0008\u000A-\u001F\u007F]/g;

export function sanitizeParamString(value: string): string {
  return value.replace(QUERY_PARAM_CONTROL_CHARS_REGEX, "");
}

export function sanitizeParamsValue(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return sanitizeParamString(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeParamsValue(item, seen));
  }

  if (value && typeof value === "object") {
    if (seen.has(value)) return value;
    seen.add(value);

    const record = value as Record<string, unknown>;
    for (const [key, nestedValue] of Object.entries(record)) {
      record[key] = sanitizeParamsValue(nestedValue, seen);
    }
  }

  return value;
}

function redactValue(value: any): any {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value === "object") return redactObject(value);
  return value;
}

function redactObject(obj: Record<string, any>) {
  const out: Record<string, any> = {};
  for (const k of Object.keys(obj)) {
    try {
      if (SENSITIVE_FIELDS.has(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(obj[k]);
      }
    } catch (e) {
      out[k] = "[REDACTION_ERROR]";
    }
  }
  return out;
}

function hashSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

export function normalizeAndValidateEmail(
  rawEmail: unknown,
): { email: string; domain: string } | null {
  if (typeof rawEmail !== "string") return null;

  const trimmed = rawEmail.trim().replace(/[\uFF0E\u3002\uFF61]/g, ".");
  if (!trimmed || trimmed.length > 320) return null;

  const parsed = z.string().email().safeParse(trimmed);
  if (!parsed.success) return null;

  const normalized = trimmed.toLowerCase();
  const parts = normalized.split("@");
  if (parts.length !== 2) return null;

  const [localPart, domainPart] = parts;
  if (!localPart || !domainPart) return null;

  if (
    domainPart.startsWith(".") ||
    domainPart.endsWith(".") ||
    domainPart.includes("..")
  ) {
    return null;
  }

  return { email: normalized, domain: domainPart };
}

export async function buildApp(opts: AppOptions = {}) {
  const fastify = Fastify({
    trustProxy: parseTrustedProxyCount(String(env.TRUSTED_PROXY_COUNT)),
    logger:
      opts.logger !== undefined
        ? opts.logger
        : createLoggerOptions({ level: env.LOG_LEVEL }),
    requestTimeout: REQUEST_TIMEOUT_MS,
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    bodyLimit: 1_048_576,
    ajv: {
      customOptions: {
        removeAdditional: false,
      },
    },
  });

  // #386 — exponential backoff retry strategy
  const redis = opts.redis ?? createRedisClient(env.REDIS_URL, fastify.log);
  sharedRedis = redis;

  registerRequestId(fastify);
  registerErrorHandler(fastify);
  registerTracing(fastify);
  registerServiceAuth(fastify, opts.interServiceSecret ?? env.INTER_SERVICE_SECRET);

  // Issue #908 — timing-safe admin API key guard
  if (env.ADMIN_API_KEY) {
    fastify.decorate('adminAuth', createAdminApiKeyAuth(env.ADMIN_API_KEY));
  }

  // Centralized query and path parameter sanitization preHandler hook:
  // Recursively strips unsafe ASCII control characters (0x00-0x1F except \t, 0x7F)
  fastify.addHook("preHandler", async (request: FastifyRequest) => {
    if (request.query && typeof request.query === "object") {
      sanitizeParamsValue(request.query);
    }
    if (request.params && typeof request.params === "object") {
      sanitizeParamsValue(request.params);
    }
  });

  // Transparent field-level decryption before sending API responses:
  fastify.addHook("preSerialization", async (_request, _reply, payload) => {
    return decryptSensitiveFields(payload);
  });

  // Guards against decompression bombs: Fastify's own bodyLimit only checks
  // the compressed (on-the-wire) size, so a small gzip payload could otherwise
  // decompress to well beyond the intended cap before anything notices.
  fastify.addHook("preParsing", async (request, _reply, payload) => {
    const contentEncoding = request.headers["content-encoding"];
    if (!contentEncoding || contentEncoding === "identity") {
      return payload;
    }
    if (contentEncoding !== "gzip") {
      return payload;
    }

    // The decompressed size no longer matches the original (compressed)
    // Content-Length, so drop it — otherwise Fastify's own body reader
    // rejects the request with FST_ERR_CTP_INVALID_CONTENT_LENGTH.
    delete request.headers["content-length"];

    const { input, output } = createLimitedGunzipStream(
      MAX_DECOMPRESSED_BODY_BYTES,
    );
    payload.pipe(input);
    return output;
  });

  const prisma = opts.prisma ?? getDefaultPrisma();
  const activeMerchantCache = opts.merchantCache ?? merchantCache;
  const indexerClient =
    opts.indexerClient ??
    createIndexerClient({
      baseUrl: env.INDEXER_URL,
      serviceToken: env.INTER_SERVICE_SECRET,
      logger: fastify.log,
      timeoutMs: env.READ_TIMEOUT_MS,
    });
  const settlementClient =
    opts.settlementClient ??
    createSettlementClient({
      baseUrl: env.SETTLEMENT_ENGINE_URL,
      serviceToken: env.INTER_SERVICE_SECRET,
      logger: fastify.log,
      timeoutMs: env.WRITE_TIMEOUT_MS,
    });
  const fxClient =
    opts.fxClient ??
    createFxClient({
      baseUrl: env.FX_ENGINE_URL,
      serviceToken: env.INTER_SERVICE_SECRET,
      logger: fastify.log,
      timeoutMs: env.READ_TIMEOUT_MS,
    });
  const logAuditEvent = createAuditLogger(
    prisma as unknown as Parameters<typeof createAuditLogger>[0],
    fastify.log,
  );

  // Setup plugins
  fastify.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: { policy: "require-corp" },
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    hsts: { maxAge: 31536000 },
  });

  // Per-request timeout: replies 408 once the configured limit elapses so a
  // hung handler cannot hold the connection open. A client may shorten (never
  // extend) the limit with x-client-timeout-ms. The limit is read from
  // GATEWAY_TIMEOUT_CONFIG on every request.
  const requestTimers = new WeakMap<FastifyRequest, NodeJS.Timeout>();
  fastify.addHook(
    "onRequest",
    async (request: FastifyRequest, reply: FastifyReply) => {
      (request as FastifyRequest & { __startTime?: number }).__startTime =
        Date.now();
      const abortController = new AbortController();
      (request as FastifyRequest & { __abortController?: AbortController })
        .__abortController = abortController;
      const configured = GATEWAY_TIMEOUT_CONFIG.requestTimeoutMs;
      const requested = Number(request.headers[CLIENT_TIMEOUT_HEADER]);
      const limitMs =
        Number.isInteger(requested) && requested > 0 && requested < configured
          ? requested
          : configured;
      const timer = setTimeout(() => {
        if (reply.sent || reply.raw.headersSent || reply.raw.writableEnded) {
          return;
        }
        abortController.abort();
        request.log.warn(
          { method: request.method, url: request.url, limitMs },
          "Request timed out",
        );
        reply
          .code(408)
          .send(
            createErrorResponse(
              ErrorCodes.REQUEST_TIMEOUT,
              "Request Timeout",
              undefined,
              request.id,
            ),
          );
      }, limitMs);
      timer.unref();
      requestTimers.set(request, timer);
    },
  );
  fastify.addHook("onResponse", async (request: FastifyRequest) => {
    const timer = requestTimers.get(request);
    if (timer) clearTimeout(timer);
  });
  fastify.addHook("onRequestAbort", async (request: FastifyRequest) => {
    const timer = requestTimers.get(request);
    if (timer) clearTimeout(timer);
  });

  fastify.addHook("onSend", async (_request, reply, _payload) => {
    reply.header(
      GATEWAY_TIMEOUT_CONFIG.responseHeader,
      String(GATEWAY_TIMEOUT_CONFIG.requestTimeoutMs),
    );
    if (!reply.getHeader("permissions-policy")) {
      reply.header(
        "Permissions-Policy",
        "geolocation=(), microphone=(), camera=()",
      );
    }
  });

  if (env.ALLOWED_ORIGINS.includes('*')) {
    throw new Error(
      'CORS misconfiguration: ALLOWED_ORIGINS cannot contain "*" when credentials are enabled.',
    );
  }

  fastify.register(cors, {
    origin: env.ALLOWED_ORIGINS,
    credentials: true,
  });

  fastify.register(compression, {
    threshold: 1024,
  });

  fastify.register(fastifyJwt, {
    secret: env.JWT_SECRET,
    sign: {
      expiresIn: env.JWT_EXPIRES_IN,
    },
  });

  await fastify.register(swagger, {
    openapi: {
      info: { title: "BettaPay API", version: SERVICE_VERSION },
      servers: [{ url: "http://localhost:3000" }],
    },
  });

  fastify.get(
    "/api/docs/json",
    {
      config: { rateLimit: false },
    },
    async (_req, reply) => {
      const doc = fastify.swagger() as {
        paths?: Record<string, unknown>;
      };
      return reply.send(doc);
    },
  );

  // Rate limiting: global default and route overrides.
  // Issue #559 — the primary bucket is keyed per authenticated merchant
  // (falling back to the client IP for anonymous traffic) so merchants
  // sharing one NAT address cannot throttle each other.
  const GLOBAL_RATE_LIMIT_MAX = 1000;
  const isRateLimitDisabled = () =>
    process.env.RATE_LIMIT_ENABLED === 'false' || process.env.RATE_LIMIT_ENABLED === '0';

  const rateLimitVerify = (token: string): unknown =>
    (fastify.jwt as { verify: (t: string) => unknown }).verify(token);

  const merchantKeyGenerator = (request: any): string =>
    buildRateLimitKey(
      rateLimitIdentityOf(request as RateLimitRequestLike, rateLimitVerify),
    );

  const redis = opts.redis ?? createRedisClient(env.REDIS_URL, fastify.log);
  sharedRedis = redis;

  // Rate-limit plugin backs `createRateLimit` and (via the shared Redis store)
  // keeps counters consistent across replicas. `global: false` keeps the
  // plugin's own per-route enforcement off so the merchant-aware hooks below
  // remain the single increment point (Issue #559) — one counter per request.
  await fastify.register(rateLimit, {
    global: false,
    redis,
    skipOnError: true,
    max: GLOBAL_RATE_LIMIT_MAX,
    timeWindow: "1 minute",
    keyGenerator: merchantKeyGenerator,
    errorResponseBuilder: (_request: any, context: { after: string }) =>
      ({
        statusCode: 429,
        ...createErrorResponse(
          ErrorCodes.RATE_LIMITED,
          `Rate limit exceeded, retry in ${context.after}`,
        ),
      }) as any,
    addHeaders: {
      "x-ratelimit-limit": true,
      "x-ratelimit-remaining": true,
      "x-ratelimit-reset": true,
      "retry-after": true,
    },
  });

  // Primary rate-limit enforcement. One checker per route, keyed by merchant
  // (Issue #559). Like the plugin's global:true contract — and the onSend
  // header writer below — every route is limited unless it opts out via
  // `config: { rateLimit: false }`; routes without an explicit override use
  // the global max. On success the request passes through and the result is
  // stashed on the request so onSend can emit X-RateLimit-* headers without a
  // second increment. On exhaustion we 429 here with the gateway error
  // envelope and a Retry-After, mirroring the plugin's 429 header shape.
  const GLOBAL_LIMITER_KEY = {};
  const primaryLimiters = new WeakMap<
    object,
    (req: any) => Promise<{
      isExceeded?: boolean;
      max?: number;
      remaining?: number;
      ttlInSeconds?: number;
    }>
  >();
  const rateLimitResults = new WeakMap<
    object,
    { max?: number; remaining?: number; ttlInSeconds?: number }
  >();
  fastify.addHook("onRequest", async (request: any, reply: any) => {
    if (isRateLimitDisabled()) return;
    const routeConfig = request.routeOptions?.config as
      | { rateLimit?: false | Record<string, unknown> }
      | undefined;
    if (routeConfig?.rateLimit === false) return;

    const limiterKey = routeConfig ?? GLOBAL_LIMITER_KEY;
    let checkPrimary = primaryLimiters.get(limiterKey);
    if (!checkPrimary) {
      const override =
        routeConfig && typeof routeConfig.rateLimit === "object"
          ? routeConfig.rateLimit
          : {};
      checkPrimary = fastify.createRateLimit({
        max: GLOBAL_RATE_LIMIT_MAX,
        timeWindow: "1 minute",
        ...override,
        keyGenerator: merchantKeyGenerator,
      }) as (req: any) => Promise<{
        isExceeded?: boolean;
        max?: number;
        remaining?: number;
        ttlInSeconds?: number;
      }>;
      primaryLimiters.set(limiterKey, checkPrimary);
    }

    const result = await checkPrimary(request);
    rateLimitResults.set(request, {
      max: result.max,
      remaining: result.remaining,
      ttlInSeconds: result.ttlInSeconds,
    });
    if (result.isExceeded === true) {
      const ttl = result.ttlInSeconds ?? 60;
      const max =
        typeof result.max === "number" ? result.max : GLOBAL_RATE_LIMIT_MAX;
      return reply
        .code(429)
        .header("X-RateLimit-Limit", max)
        .header("X-RateLimit-Remaining", 0)
        .header("X-RateLimit-Reset", ttl)
        .header("Retry-After", String(ttl))
        .send({
          statusCode: 429,
          ...createErrorResponse(
            ErrorCodes.RATE_LIMITED,
            "Rate limit exceeded, retry later",
          ),
        });
    }
  });
  // Issue #559 — nested per-IP ceiling for authenticated traffic. Anonymous
  // requests already live in the IP bucket via the primary key; authenticated
  // requests get a second, looser check against their address so one address
  // cannot multiply its allowance by minting merchant tokens. The ceiling is
  // the roomier of the global and route limits so the primary bucket — not
  // the ceiling — is what a merchant normally exhausts first. Checkers are
  // cached per ceiling value; each carries its own store.
  const nestedIpCheckers = new Map<
    number,
    (req: any) => Promise<{ isExceeded?: boolean; ttlInSeconds?: number }>
  >();
  fastify.addHook("onRequest", async (request: any, reply: any) => {
    if (isRateLimitDisabled()) return;
    const routeConfig = request.routeOptions?.config as
      | { rateLimit?: false | Record<string, unknown> }
      | undefined;
    if (routeConfig?.rateLimit === false) return;

    const identity = rateLimitIdentityOf(
      request as RateLimitRequestLike,
      rateLimitVerify,
    );
    if (!needsNestedIpLimit(identity)) return;

    const routeMax =
      routeConfig &&
      typeof routeConfig.rateLimit === "object" &&
      typeof (routeConfig.rateLimit as any).max === "number"
        ? (routeConfig.rateLimit as any).max
        : GLOBAL_RATE_LIMIT_MAX;
    const ceiling = Math.max(routeMax, GLOBAL_RATE_LIMIT_MAX);

    let checkNestedIpLimit = nestedIpCheckers.get(ceiling);
    if (!checkNestedIpLimit) {
      checkNestedIpLimit = fastify.createRateLimit({
        max: ceiling,
        timeWindow: "1 minute",
        keyGenerator: (req: any) =>
          buildIpRateLimitKey(
            rateLimitIdentityOf(req as RateLimitRequestLike, rateLimitVerify),
          ),
      }) as (req: any) => Promise<{
        isExceeded?: boolean;
        ttlInSeconds?: number;
      }>;
      nestedIpCheckers.set(ceiling, checkNestedIpLimit);
    }

    const result = await checkNestedIpLimit(request);
    if (result.isExceeded === true) {
      return reply
        .code(429)
        .header("Retry-After", String(result.ttlInSeconds ?? 60))
        .send(
          createErrorResponse(
            ErrorCodes.RATE_LIMITED,
            "Rate limit exceeded for this address",
          ),
        );
    }
  });

  // Exposes standard X-RateLimit-* response headers on every rate-limited
  // route, sourced from the primary limiter's result (already counted once in
  // the onRequest hook above) so the headers and the 429 threshold always
  // describe the same bucket. Routes opted out via
  // `config: { rateLimit: false }` (e.g. health checks) are skipped.

  function parseWindowToSeconds(window: string | number | undefined): number {
    if (typeof window === 'number') {
      return Math.max(1, Math.floor(window / 1000));
    }
    if (!window || typeof window !== 'string') {
      return 60;
    }
    const str = window.trim().toLowerCase();
    if (str.includes('minute') || str.includes('m')) {
      const num = parseInt(str, 10);
      return (isNaN(num) ? 1 : num) * 60;
    }
    if (str.includes('hour') || str.includes('h')) {
      const num = parseInt(str, 10);
      return (isNaN(num) ? 1 : num) * 3600;
    }
    if (str.includes('second') || str.includes('s')) {
      const num = parseInt(str, 10);
      return isNaN(num) ? 1 : num;
    }
    const num = parseInt(str, 10);
    return isNaN(num) ? 60 : Math.max(1, Math.floor(num / 1000));
  }

  fastify.addHook(
    "onSend",
    async (request: FastifyRequest, reply: FastifyReply, payload) => {
      const routeConfig = request.routeOptions?.config as
        | { rateLimit?: false | Record<string, unknown> }
        | undefined;
      if (!routeConfig || routeConfig.rateLimit === false) {
        return payload;
      }

      const result = rateLimitResults.get(request) ?? {};

      const max =
        typeof result.max === "number"
          ? result.max
          : typeof routeConfig.rateLimit === "object" &&
            typeof (routeConfig.rateLimit as any).max === "number"
            ? (routeConfig.rateLimit as any).max
            : 1000;
      const windowStr =
        (typeof routeConfig.rateLimit === "object" &&
          (routeConfig.rateLimit as any).timeWindow) ||
        "1 minute";
      const windowSeconds = parseWindowToSeconds(windowStr);

      const disabled = isRateLimitDisabled();
      const remaining = disabled ? max : (result.remaining ?? 0);
      const ttl = result.ttlInSeconds ?? windowSeconds;

      reply.header("X-RateLimit-Limit", max);
      reply.header("X-RateLimit-Remaining", remaining);
      reply.header(
        "X-RateLimit-Reset",
        Math.ceil(Date.now() / 1000) + ttl,
      );
      reply.header("X-RateLimit-Policy", `${max};w=${windowSeconds}`);

      return payload;
    },
  );

  // --- Same-origin enforcement --------------------------------------------------
  // Reject cross-origin mutations that lack an explicit CORS preflight.
  // State-changing requests without an Origin header must include an
  // `x-csrf-check` header to prove the caller is aware of the mutation.
  // GET/HEAD/OPTIONS are exempt since they cannot cause state changes.
  const ALLOWED_ORIGINS_SET = new Set(
    env.ALLOWED_ORIGINS.map((o) => o.toLowerCase()),
  );

  fastify.addHook(
    "onRequest",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const method = request.method;
      if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

      const origin = request.headers.origin;
      if (origin) {
        const normalised = origin.trim().replace(/\/+$/, "").toLowerCase();
        const isAllowed = [...ALLOWED_ORIGINS_SET].some((allowed) =>
          timingSafeStrEqual(normalised, allowed),
        );

        if (!isAllowed) {
          request.log.warn(
            { origin, method, url: request.url },
            "Rejected cross-origin mutation",
          );
          return reply
            .code(403)
            .send(
              createErrorResponse(
                ErrorCodes.INVALID_ORIGIN,
                "Request origin is not allowed",
              ),
            );
        }
      } else {
        const csrfCheck = request.headers["x-csrf-check"];
        if (!csrfCheck) {
          request.log.warn(
            { method, url: request.url },
            "Rejected mutation without Origin or CSRF header",
          );
          return reply
            .code(403)
            .send(
              createErrorResponse(
                ErrorCodes.INVALID_ORIGIN,
                "Missing Origin or x-csrf-check header",
              ),
            );
        }
      }
    },
  );

  // Request body logging for mutation endpoints
  async function logRequestBody(request: FastifyRequest, reply: FastifyReply) {
    if (request.body && typeof request.body === "object") {
      const cloned = JSON.parse(JSON.stringify(request.body));
      for (const key of SENSITIVE_FIELDS) {
        if (key in cloned) {
          cloned[key] = "[REDACTED]";
        }
      }
      const logLevel = isProduction ? "debug" : "info";
      request.log[logLevel](
        { requestId: request.id, body: cloned },
        "incoming request body",
      );
    }
  }

  // Flags a request as an authentication rejection so the onResponse audit
  // hook (#665) can persist a queryable row. Only the fact of the rejection is
  // recorded downstream — never the credential that caused it.
  function markAuthRejected(request: FastifyRequest): void {
    (request as AuthFailureMarkedRequest).authFailed = true;
  }

  // Authentication hook — verifies the JWT, rejects revoked tokens (jti
  // blocklist), and keeps the per-merchant session index fresh.
  fastify.decorate(
    "authenticate",
    async function (request: FastifyRequest, reply: FastifyReply) {
      try {
        await request.jwtVerify();
        const payload = request.user as MerchantJwtPayload;
        if (payload.jti && (await isJtiRevoked(payload.jti))) {
          markAuthRejected(request);
          return reply
            .code(401)
            .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, "Unauthorized"));
        }
      } catch (err) {
        request.log.error(err);
        markAuthRejected(request);
        return reply
          .code(401)
          .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, "Unauthorized"));
      }

      const jti = (request.user as any)?.jti;
      const merchantId = (request.user as any)?.merchantId;
      if (!jti || !merchantId) {
        return;
      }

      try {
        const ok = await updateSessionLastUsed(jti, merchantId);
        if (!ok) {
          request.log.warn(
            { jti, merchantId },
            "[Auth] JWT session missing or revoked",
          );
          markAuthRejected(request);
          return reply
            .code(401)
            .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, "Unauthorized"));
        }
      } catch (err: any) {
        request.log.error(
          { err, jti, merchantId },
          "[Auth] Session validation failed",
        );
        return reply
          .code(503)
          .send(
            createErrorResponse(
              ErrorCodes.INTERNAL_ERROR,
              "Authentication service unavailable",
            ),
          );
      }
    },
  );

  // Per-merchant concurrent request limiting via Redis.
  // Uses INCR with a TTL so that abandoned connections (e.g. dropped before
  // onResponse fires) are automatically cleaned up after 30 seconds.
  const MERCHANT_CONCURRENCY_TTL_SEC = 30;
  const merchantMaxConcurrency = env.MERCHANT_MAX_CONCURRENCY;

  fastify.addHook(
    "preHandler",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const merchantId = (request.user as any)?.merchantId;
      if (!merchantId) return;

      const key = `concurrency:${merchantId}`;
      try {
        const count = await redis.incr(key);
        if (count === 1) {
          await redis.expire(key, MERCHANT_CONCURRENCY_TTL_SEC);
        }
        if (count > merchantMaxConcurrency) {
          await redis.decr(key);
          return reply
            .code(429)
            .header("Retry-After", "1")
            .send(
              createErrorResponse(
                ErrorCodes.CONCURRENCY_EXCEEDED,
                "Too many concurrent requests",
              ),
            );
        }
        (request as ConcurrencyAcquiredRequest).__concurrencyAcquired = true;
      } catch (err) {
        request.log.error(
          { err, merchantId },
          "Concurrency limiter Redis error — allowing request through",
        );
      }
    },
  );

  fastify.addHook(
    "onResponse",
    async (request: FastifyRequest) => {
      const marked = request as ConcurrencyAcquiredRequest;
      if (!marked.__concurrencyAcquired) return;
      marked.__concurrencyAcquired = false;

      const merchantId = (request.user as any)?.merchantId;
      if (!merchantId) return;

      const key = `concurrency:${merchantId}`;
      try {
        await redis.decr(key);
      } catch (err) {
        request.log.error(
          { err, merchantId },
          "Concurrency limiter Redis DECR error",
        );
      }
    },
  );

  // Issue #889 — record latency after every response.
  fastify.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions?.url ?? "unknown";
    httpRequestDurationHistogram.observe(
      {
        method: request.method,
        route,
        status_code: String(reply.statusCode),
      },
      reply.elapsedTime / 1000,
    );
  });

  fastify.addHook("preHandler", async (request) => {
    if (request.body !== undefined) {
      request.body = sanitizeInput(request.body);
    }
  });

  // Zod validation runs inside route handlers after this global preHandler, so
  // schemas receive trimmed, control-character-free, NFC-normalized strings.

  auditRouteAuthPolicy(fastify, { mode: "enforce" });

  // Persist authentication rejections to the audit log (#665). Auth probing was
  // log-only, so security review had no queryable rejection history; this adds
  // one without ever changing what the caller sees.
  //
  // Best-effort end to end: `logAuditEvent` already swallows DB errors, and the
  // explicit catch guarantees an audit-layer problem can never surface on the
  // response path. No tokens, headers, cookies or query strings are recorded —
  // only the route, the caller's IP reputation score and the timestamp (ip and
  // createdAt are filled in by the audit logger itself).
  fastify.addHook("onResponse", async (request, reply) => {
    const rejected = (request as AuthFailureMarkedRequest).authFailed === true;
    if (!rejected && reply.statusCode !== 401) return;

    // Route pattern (e.g. "/api/auth/refresh") rather than the raw URL, so
    // rejections group by endpoint and no query-string credential is stored.
    const path = request.routeOptions?.url ?? request.url.split("?")[0];
    const ipReputationScore = await getAuthIpScore(getClientIp(request));

    await logAuditEvent(
      "auth.rejected",
      "request",
      request.id,
      { path, method: request.method, ipReputationScore, rejectedAt: new Date().toISOString() },
      request,
    ).catch(() => null);
  });

  // Routes
  registerGatewayHealthRoutes({
    fastify,
    prisma,
    env: {
      FX_ENGINE_URL: env.FX_ENGINE_URL,
      SETTLEMENT_ENGINE_URL: env.SETTLEMENT_ENGINE_URL,
      INDEXER_URL: env.INDEXER_URL,
    },
    startTime,
    serviceVersion: SERVICE_VERSION,
    fetchImpl: opts.fetchImpl,
    redisPing: async () => redis.ping(),
  });

  // --- Wallet Auth Challenge Store ----------------------------------------------
  // #386 — exponential backoff retry strategy

  const domainEvents =
    opts.domainEventsQueue ??
    new Queue("domain-events", {
      connection: {
        url: env.REDIS_URL,
        maxRetriesPerRequest: null,
      },
    });

  if (typeof (domainEvents as any)?.on === "function") {
    (domainEvents as any).on("error", (err: unknown) => {
      fastify.log.warn({ err }, "domain-events queue error (non-fatal)");
    });
  }
  if ((domainEvents as any)?.connection) {
    (domainEvents as any).connection.on("error", () => {});
  }

  // Release the Redis connection when the app closes so tests (and workers)
  // don't leak sockets and hang the process.
  fastify.addHook("onClose", async () => {
    if (typeof (domainEvents as any)?.close === "function") {
      await (domainEvents as any).close().catch(() => {});
      if ((domainEvents as any)?.connection) {
        (domainEvents as any).connection.on("error", () => {});
      }
    }
    if (typeof (redis as any)?.quit === "function") {
      await (redis as any).quit().catch(() => {});
    }
    if (typeof (redis as any)?.disconnect === "function") {
      (redis as any).disconnect();
    }
  });

  // --- Auth IP reputation, token refresh & nonce replay (#task.md) -------------
  // IPs accumulate a score in Redis on failed auth attempts and decay on
  // success. Above the threshold the IP is blocked with a 5-minute Retry-After.
  const AUTH_IP_THRESHOLD = parseInt(
    process.env.AUTH_IP_THRESHOLD || "20",
    10,
  );
  const AUTH_IP_SCORE_TTL_SECONDS = 15 * 60;
  const AUTH_IP_RETRY_AFTER_SECONDS = 300;
  const REFRESH_RATE_LIMIT_MAX = 10;
  const REFRESH_RATE_LIMIT_SECONDS = 60;
  const NONCE_TTL_SECONDS = 5 * 60;

  function authIpScoreKey(ip: string): string {
    return "auth_ip_score:" + ip;
  }

  function revokedJtiKey(jti: string): string {
    return "revoked_jti:" + jti;
  }

  function usedNonceKey(nonce: string): string {
    return "used_nonce:" + nonce;
  }

  function refreshRateKey(merchantId: string): string {
    return "auth_refresh_rate:" + merchantId;
  }

  async function getAuthIpScore(ip: string): Promise<number> {
    try {
      return Number((await redis.get(authIpScoreKey(ip))) ?? "0");
    } catch (err) {
      fastify.log.warn(
        { err: (err as Error).message, ip },
        "Failed to read auth IP score from Redis — treating as 0",
      );
      return 0;
    }
  }

  async function updateAuthIpScore(ip: string, delta: number): Promise<number> {
    // Best-effort: auth-IP scoring is advisory. If Redis is unavailable we log
    // and carry on rather than turning an auth validation failure into a 500.
    const key = authIpScoreKey(ip);
    try {
      if (delta > 0) {
        const score = await redis.incrby(key, delta);
        await redis.expire(key, AUTH_IP_SCORE_TTL_SECONDS);
        return score;
      }
      const current = Number((await redis.get(key)) ?? "0");
      const next = Math.max(0, current + delta);
      if (next === 0) await redis.del(key);
      else await redis.set(key, String(next), "EX", AUTH_IP_SCORE_TTL_SECONDS);
      return next;
    } catch (err) {
      fastify.log.warn(
        { err: (err as Error).message, ip },
        "Failed to update auth IP score in Redis",
      );
      return 0;
    }
  }

  async function enforceAuthIpReputation(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | void> {
    let score = 0;
    try {
      score = await getAuthIpScore(getClientIp(request));
    } catch (err) {
      // Redis is unavailable — cannot verify reputation, so allow the request.
      request.log.warn(
        { err: (err as Error).message, ip: getClientIp(request) },
        "Auth IP reputation check skipped (Redis unavailable)",
      );
    }
    if (score >= AUTH_IP_THRESHOLD) {
      // Return the reply so the route handler does not run after the 429 (#983).
      return reply
        .header("Retry-After", String(AUTH_IP_RETRY_AFTER_SECONDS))
        .code(429)
        .send(
          createErrorResponse(
            ErrorCodes.RATE_LIMITED,
            "Too many failed authentication attempts",
          ),
        );
    }
  }

  async function recordAuthIpFailure(
    request: FastifyRequest,
  ): Promise<void> {
    await updateAuthIpScore(getClientIp(request), 1);
  }

  async function recordAuthIpSuccess(
    request: FastifyRequest,
  ): Promise<void> {
    await updateAuthIpScore(getClientIp(request), -1);
  }

  async function isJtiRevoked(jti: string): Promise<boolean> {
    return (await redis.exists(revokedJtiKey(jti))) === 1;
  }

  async function revokeJti(jti: string, ttlSeconds: number): Promise<void> {
    await redis.set(revokedJtiKey(jti), "1", "EX", ttlSeconds);
  }

  /** Atomically revokes `jti`; true only for the single caller that claimed it. */
  async function claimJti(jti: string, ttlSeconds: number): Promise<boolean> {
    return (await redis.set(revokedJtiKey(jti), "1", "EX", ttlSeconds, "NX")) === "OK";
  }

  async function incrementRefreshRate(merchantId: string): Promise<number> {
    const rateKey = refreshRateKey(merchantId);
    const count = await redis.incr(rateKey);
    if (count === 1) await redis.expire(rateKey, REFRESH_RATE_LIMIT_SECONDS);
    return count;
  }

  async function markNonceUsed(nonce: string): Promise<boolean> {
    return (
      (await redis.set(
        usedNonceKey(nonce),
        "1",
        "EX",
        NONCE_TTL_SECONDS,
        "NX",
      )) === "OK"
    );
  }

  function decodeWalletSignature(signature: string): Buffer {
    const trimmed = signature.trim();
    if (/^[0-9a-f]+$/i.test(trimmed) && trimmed.length % 2 === 0) {
      return Buffer.from(trimmed, "hex");
    }
    return Buffer.from(trimmed, "base64");
  }

  function verifyWalletSignature(
    address: string,
    challenge: string,
    signature: string,
  ): boolean {
    try {
      return Keypair.fromPublicKey(address).verify(
        Buffer.from(challenge, "utf8"),
        decodeWalletSignature(signature),
      );
    } catch (err) {
      return false;
    }
  }


  // Signs a merchant JWT with a fresh jti and registers the matching session in
  // Redis so the authenticate hook can keep the session index fresh and the
  // refresh flow can revoke the old token.
  async function signMerchantJwt(
    merchantId: string,
    ownerId: string,
  ): Promise<string> {
    const jti = await createAuthSession(merchantId, "unknown");
    return fastify.jwt.sign({ merchantId, ownerId, jti });
  }

  const GOOGLE_AUTH_LOCKOUT_KEY_PREFIX = "auth_fail:google:";
  const SESSION_KEY_PREFIX = "session:";
  const SESSION_INDEX_PREFIX = "sessions:";
  const SESSION_LIMIT_PER_MERCHANT = 10;

  async function getSessionMetadata(jti: string) {
    const sessionRaw = await redis.get(`${SESSION_KEY_PREFIX}${jti}`);
    if (!sessionRaw) return null;
    return JSON.parse(sessionRaw) as {
      merchantId: string;
      deviceInfo: string;
      createdAt: string;
      lastUsedAt: string;
    };
  }

  async function updateSessionLastUsed(jti: string, merchantId: string) {
    const session = await getSessionMetadata(jti);
    if (!session || session.merchantId !== merchantId) return false;
    session.lastUsedAt = new Date().toISOString();
    await Promise.all([
      redis.set(`${SESSION_KEY_PREFIX}${jti}`, JSON.stringify(session)),
      redis.zadd(
        `${SESSION_INDEX_PREFIX}${merchantId}`,
        Date.parse(session.lastUsedAt),
        jti,
      ),
    ]);
    return true;
  }

  async function createAuthSession(merchantId: string, deviceInfo: string) {
    const jti = crypto.randomBytes(16).toString("hex");
    const session = {
      merchantId,
      deviceInfo,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };
    const indexKey = `${SESSION_INDEX_PREFIX}${merchantId}`;

    await redis.set(`${SESSION_KEY_PREFIX}${jti}`, JSON.stringify(session));
    await redis.zadd(indexKey, Date.parse(session.lastUsedAt), jti);

    const totalSessions = await redis.zcard(indexKey);
    if (totalSessions > SESSION_LIMIT_PER_MERCHANT) {
      const toRemove = await redis.zrange(
        indexKey,
        0,
        totalSessions - SESSION_LIMIT_PER_MERCHANT - 1,
      );
      if (toRemove.length > 0) {
        await Promise.all(
          toRemove.map((oldJti) => redis.del(`${SESSION_KEY_PREFIX}${oldJti}`)),
        );
        await redis.zrem(indexKey, ...toRemove);
      }
    }

    return jti;
  }

  async function listAuthSessions(merchantId: string) {
    const indexKey = `${SESSION_INDEX_PREFIX}${merchantId}`;
    const jtis = await redis.zrange(indexKey, 0, -1);
    const sessions = await Promise.all(
      jtis.map(async (jti) => {
        const metadata = await getSessionMetadata(jti);
        return metadata ? { jti, ...metadata } : null;
      }),
    );
    return sessions.filter(
      (
        session,
      ): session is {
        jti: string;
        merchantId: string;
        deviceInfo: string;
        createdAt: string;
        lastUsedAt: string;
      } => Boolean(session),
    );
  }

  async function revokeAuthSession(merchantId: string, jti: string) {
    const metadata = await getSessionMetadata(jti);
    if (!metadata || metadata.merchantId !== merchantId) return false;
    await Promise.all([
      redis.del(`${SESSION_KEY_PREFIX}${jti}`),
      redis.zrem(`${SESSION_INDEX_PREFIX}${merchantId}`, jti),
    ]);
    return true;
  }

  async function getGoogleAuthLockoutCount(email: string) {
    return parseInt(
      (await redis.get(`${GOOGLE_AUTH_LOCKOUT_KEY_PREFIX}${email}`)) || "0",
      10,
    );
  }

  async function incrementGoogleAuthLockout(email: string) {
    const lockoutKey = `${GOOGLE_AUTH_LOCKOUT_KEY_PREFIX}${email}`;
    const count = await redis.incr(lockoutKey);
    await redis.expire(lockoutKey, env.AUTH_LOCKOUT_MINUTES * 60);
    return count;
  }

  async function resetGoogleAuthLockout(email: string) {
    await redis
      .del(`${GOOGLE_AUTH_LOCKOUT_KEY_PREFIX}${email}`)
      .catch(() => {});
  }

  fastify.post('/api/auth/refresh', {
    preHandler: [enforceAuthIpReputation]
  }, async (request, reply) => {
  try {
    await request.jwtVerify();
  } catch (err) {
    request.log.error(err);
    await recordAuthIpFailure(request);
    markAuthRejected(request);
    return reply.code(401).send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Unauthorized'));
  }

  const payload = request.user as MerchantJwtPayload;
  if (!payload.merchantId || !payload.ownerId || !payload.jti || !payload.exp) {
    await recordAuthIpFailure(request);
    markAuthRejected(request);
    return reply.code(401).send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Unauthorized'));
  }

  if (await isJtiRevoked(payload.jti)) {
    await recordAuthIpFailure(request);
    markAuthRejected(request);
    return reply.code(401).send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Unauthorized'));
  }

  const remainingLifetime = payload.exp - Math.floor(Date.now() / 1000);
  if (remainingLifetime <= 0) {
    await recordAuthIpFailure(request);
    markAuthRejected(request);
    return reply.code(401).send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Unauthorized'));
  }

  // Read straight from the database: a cached row could let a merchant that was
  // just suspended or deleted keep refreshing.
  const merchant = await prisma.merchant.findFirst({ where: { id: payload.merchantId } });
  if (!merchant) {
    await recordAuthIpFailure(request);
    markAuthRejected(request);
    return reply.code(401).send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Unauthorized'));
  }
  if (merchant.deletedAt != null || merchant.status === 'suspended') {
    return reply
      .code(403)
      .send(createErrorResponse(ErrorCodes.MERCHANT_SUSPENDED, 'Merchant is suspended'));
  }

  const refreshCount = await incrementRefreshRate(payload.merchantId);
  if (refreshCount > REFRESH_RATE_LIMIT_MAX) {
    return reply
      .header('Retry-After', String(REFRESH_RATE_LIMIT_SECONDS))
      .code(429)
      .send(createErrorResponse(ErrorCodes.RATE_LIMITED, 'Too many token refresh requests'));
  }

  // Claim the jti atomically (SET NX) so concurrent refreshes with the same
  // token cannot both pass the isJtiRevoked check above.
  if (!(await claimJti(payload.jti, remainingLifetime))) {
    await recordAuthIpFailure(request);
    markAuthRejected(request);
    return reply.code(401).send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Unauthorized'));
  }
  await recordAuthIpSuccess(request);

  return reply.send({
    token: await signMerchantJwt(payload.merchantId, payload.ownerId),
  });
});

  // Wallet auth challenges are stored in Redis under a TTL (#554), so they
  // expire on their own, are visible to every gateway instance, and are
  // consumed by the first verification attempt.
  const walletChallenges = new WalletChallengeStore(redis, {
    ttlMs: WALLET_CHALLENGE_TTL_MS,
  });

fastify.post<{ Body: z.infer<typeof WalletVerifyBody> }>('/api/auth/wallet/verify', {
  preHandler: [enforceAuthIpReputation],
  config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
}, async (request, reply) => {
  let d: z.infer<typeof WalletVerifyBody>;
  try {
    d = WalletVerifyBody.parse(request.body);
  } catch (err) {
    await recordAuthIpFailure(request);
    throw err;
  }

  // ── Lockout backoff check (#902) ──────────────────────────────────────────
  try {
    if (await walletChallenges.isLockedOut(d.address)) {
      reply.header("Retry-After", "900");
      return reply
        .code(429)
        .send(
          createErrorResponse(
            ErrorCodes.WALLET_AUTH_LOCKOUT,
            "Too many failed wallet authentication attempts. Address is temporarily locked out.",
          ),
        );
    }
  } catch (err) {
    request.log.error({ err, address: d.address }, "[Auth] Unable to check wallet lockout");
  }

  // Atomically claim the server-issued challenge for this address. This is the
  // replay control: a captured, already-verified signed challenge finds
  // nothing here on a second attempt (#469).
  let consumed;
  try {
    consumed = await walletChallenges.consume(d.address);
  } catch (err) {
    request.log.error({ err }, 'Failed to read wallet challenge from Redis');
    return reply
      .code(503)
      .send(
        createErrorResponse(
          ErrorCodes.INTERNAL_ERROR,
          'Authentication service unavailable',
        ),
      );
  }

  if (consumed.status === "not_found") {
    await recordAuthIpFailure(request);
    await walletChallenges.recordFailure(d.address);
    return reply
      .code(409)
      .send(
        createErrorResponse('CHALLENGE_REUSED', 'Wallet challenge already used', undefined, request.id),
      );
  }

  if (consumed.status === "expired") {
    await recordAuthIpFailure(request);
    await walletChallenges.recordFailure(d.address);
    return reply
      .code(400)
      .send(createErrorResponse("CHALLENGE_EXPIRED", 'Challenge expired'));
  }

  const stored = consumed.challenge;

  if (stored.address !== d.address) {
    await recordAuthIpFailure(request);
    await walletChallenges.recordFailure(d.address);
    return reply
      .code(400)
      .send(
        createErrorResponse('CHALLENGE_MISMATCH', 'Wallet challenge mismatch', undefined, request.id),
      );
  }

  // If the client echoed a challenge, it must be the one we issued.
  if (d.challenge && d.challenge !== stored.challenge) {
    await recordAuthIpFailure(request);
    await walletChallenges.recordFailure(d.address);
    return reply
      .code(409)
      .send(createErrorResponse(ErrorCodes.INVALID_REQUEST, 'Challenge does not match the one issued'));
  }

  // Verify against the *stored* challenge string, never the client-supplied one.
  if (!verifyWalletSignature(d.address, stored.challenge, d.signature)) {
    await recordAuthIpFailure(request);
    await walletChallenges.recordFailure(d.address);
    markAuthRejected(request);
    return reply.code(401).send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Invalid wallet signature'));
  }

  // Reset lockout failure count on successful authentication (#902)
  await walletChallenges.resetFailures(d.address);

  // Defence in depth: also burn the raw nonce (challenge consume already made
  // replay impossible, but a used-nonce record survives a challenge-store flush).
  await markNonceUsed(stored.nonce).catch(() => {});

  await recordAuthIpSuccess(request);

  const merchant = await prisma.merchant.findFirst({
    where: {
      deletedAt: null,
      OR: [{ id: d.address }, { ownerId: d.address }],
    },
  });

  if (merchant?.status === "suspended") {
    await recordAuthIpFailure(request);
    markAuthRejected(request);
    return reply
      .code(403)
      .send(createErrorResponse(ErrorCodes.FORBIDDEN, "Merchant account is suspended"));
  }

  const response: Record<string, unknown> = { success: true, address: d.address };
  if (merchant) {
    response.token = await signMerchantJwt(merchant.id, merchant.ownerId);
  }

  return reply.send(response);
});

fastify.get('/api/admin/auth/ip-score', {
  preValidation: env.ADMIN_API_KEY
    ? [fastify.adminAuth]
    : [fastify.authenticate],
}, async (request, reply) => {
  if (!env.ADMIN_API_KEY) {
    const payload = request.user as MerchantJwtPayload;
    if (payload.merchantId !== env.ADMIN_ADDRESS) {
      return reply.code(403).send(createErrorResponse(ErrorCodes.FORBIDDEN, 'Forbidden'));
    }
  }

  const { ip } = AuthIpScoreQuery.parse(request.query ?? {});
  return { ip, score: await getAuthIpScore(ip) };
});

  interface WalletChallengeRouteBody {
    address?: unknown;
  }

  const WalletChallengeBody = z.object({
    address: z
      .string()
      .min(1, "address is required")
      .refine((address) => StrKey.isValidEd25519PublicKey(address), {
        message: "address must be a valid Stellar public key",
      }),
  });

  // Challenges are cheap to request but each one is stored, so cap how many a
  // single address may ask for. The per-IP limit is the gateway-wide one.
  const CHALLENGE_RATE_LIMIT_MAX = 10;
  const CHALLENGE_RATE_LIMIT_SECONDS = 60;

  async function incrementChallengeRate(address: string): Promise<number> {
    const rateKey = `auth_challenge_rate:${address}`;
    const count = await redis.incr(rateKey);
    if (count === 1) await redis.expire(rateKey, CHALLENGE_RATE_LIMIT_SECONDS);
    return count;
  }

  fastify.post<{ Body: WalletChallengeRouteBody }>(
    "/api/auth/challenge",
    async (request, reply) => {
      const d = WalletChallengeBody.parse(request.body);

      try {
        if ((await incrementChallengeRate(d.address)) > CHALLENGE_RATE_LIMIT_MAX) {
          return reply
            .header("Retry-After", String(CHALLENGE_RATE_LIMIT_SECONDS))
            .code(429)
            .send(
              createErrorResponse(
                ErrorCodes.RATE_LIMITED,
                "Too many challenge requests for this address",
              ),
            );
        }
      } catch (err) {
        // Best-effort like the auth IP score: Redis trouble must not block login.
        request.log.warn(
          { err: (err as Error).message },
          "Challenge rate limit skipped (Redis unavailable)",
        );
      }

      let issued;
      try {
        issued = await walletChallenges.issue(d.address);
      } catch (err) {
        request.log.error(
          { err, address: d.address },
          "[Auth] Unable to store wallet challenge",
        );
        return reply
          .code(503)
          .send(
            createErrorResponse(
              ErrorCodes.INTERNAL_ERROR,
              "Authentication service unavailable",
            ),
          );
      }

      return reply.send({
        challenge: issued.challenge,
        expiresAt: new Date(issued.expiresAt).toISOString(),
      });
    },
  );

  interface WalletVerifyRouteBody {
    address?: unknown;
    signature?: unknown;
  }

  const LegacyWalletVerifyBody = z.object({
    address: StellarAddressSchema,
    signature: z.string().min(1, "signature is required"),
    nonce: z.string().min(1).optional(),
    challenge: z.string().min(1).optional(),
  });

  fastify.post<{ Body: WalletVerifyRouteBody }>(
    "/api/auth/verify",
    {
      preHandler: [enforceAuthIpReputation],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      let d: z.infer<typeof LegacyWalletVerifyBody>;
      try {
        d = LegacyWalletVerifyBody.parse(request.body);
      } catch (err) {
        await recordAuthIpFailure(request);
        throw err;
      }

      // ── Check lockout backoff (#902) ──────────────────────────────────────────
      try {
        if (await walletChallenges.isLockedOut(d.address)) {
          reply.header("Retry-After", "900");
          return reply
            .code(429)
            .send(
              createErrorResponse(
                ErrorCodes.WALLET_AUTH_LOCKOUT,
                "Too many failed wallet authentication attempts. Address is temporarily locked out.",
              ),
            );
        }
      } catch (err) {
        request.log.error(
          { err, address: d.address },
          "[Auth] Unable to check wallet lockout",
        );
        return reply
          .code(503)
          .send(
            createErrorResponse(
              ErrorCodes.INTERNAL_ERROR,
              "Authentication service unavailable",
            ),
          );
      }

      // Consuming is atomic: the challenge is gone whatever happens next, so
      // it is single-use and a signature cannot be guessed at repeatedly
      // against one outstanding challenge (#554).
      let consumed;
      try {
        consumed = await walletChallenges.consume(d.address);
      } catch (err) {
        request.log.error(
          { err, address: d.address },
          "[Auth] Unable to read wallet challenge",
        );
        return reply
          .code(503)
          .send(
            createErrorResponse(
              ErrorCodes.INTERNAL_ERROR,
              "Authentication service unavailable",
            ),
          );
      }

      if (consumed.status === "not_found") {
        await walletChallenges.recordFailure(d.address);
        await recordAuthIpFailure(request);
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.INVALID_REQUEST,
              "Challenge not found or expired",
            ),
          );
      }

      if (consumed.status === "expired") {
        await walletChallenges.recordFailure(d.address);
        await recordAuthIpFailure(request);
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.INVALID_REQUEST,
              "Challenge expired",
            ),
          );
      }

      const challengeInfo = consumed.challenge;

      if (
        challengeInfo.address !== d.address ||
        (d.nonce && challengeInfo.nonce !== d.nonce) ||
        (d.challenge && d.challenge !== challengeInfo.challenge)
      ) {
        await walletChallenges.recordFailure(d.address);
        await recordAuthIpFailure(request);
        return reply
          .code(409)
          .send(createErrorResponse(ErrorCodes.INVALID_REQUEST, "Challenge does not match the one issued"));
      }

      if (!verifyWalletSignature(d.address, challengeInfo.challenge, d.signature)) {
        await walletChallenges.recordFailure(d.address);
        await recordAuthIpFailure(request);
        return reply
          .code(401)
          .send(
            createErrorResponse(ErrorCodes.UNAUTHORIZED, "Invalid signature"),
          );
      }

      // Reset lockout failure count on successful authentication (#902)
      await walletChallenges.resetFailures(d.address);

      let nonceClaimed: boolean;
      try {
        nonceClaimed = await markNonceUsed(challengeInfo.nonce);
      } catch (err) {
        request.log.error({ err }, "Failed to record wallet nonce");
        return reply
          .code(503)
          .send(createErrorResponse(ErrorCodes.INTERNAL_ERROR, "Authentication service unavailable"));
      }
      if (!nonceClaimed) {
        await recordAuthIpFailure(request);
        markAuthRejected(request);
        return reply
          .code(409)
          .send(createErrorResponse(ErrorCodes.INVALID_REQUEST, "Wallet nonce already used"));
      }

      const merchant = await prisma.merchant.findFirst({
        where: { OR: [{ id: d.address }, { ownerId: d.address }] },
      });
      if (merchant && (merchant.deletedAt || merchant.status === "suspended")) {
        await recordAuthIpFailure(request);
        markAuthRejected(request);
        return reply
          .code(403)
          .send(createErrorResponse(ErrorCodes.FORBIDDEN, "Merchant account is unavailable"));
      }

      await recordAuthIpSuccess(request);
      const response: Record<string, unknown> = { success: true, address: d.address };
      if (merchant) response.token = await signMerchantJwt(merchant.id, merchant.ownerId);
      return reply.send(response);
    },
  );

  interface GoogleAuthRouteBody {
    token?: unknown;
  }

  fastify.post<{ Body: GoogleAuthRouteBody }>(
    "/api/auth/google",
    async (request, reply) => {
      if (!env.GOOGLE_CLIENT_ID) {
        return reply
          .code(503)
          .send(createErrorResponse(ErrorCodes.INTERNAL_ERROR, "Google OAuth is not configured"));
      }

      const d = GoogleAuthBody.parse(request.body);

      try {
        const ticket = await googleOAuthClient.verifyIdToken({
          idToken: d.token,
          audience: env.GOOGLE_CLIENT_ID,
        });
        const payload = ticket.getPayload();
        if (!payload) {
          return reply
            .code(401)
            .send(
              createErrorResponse(
                ErrorCodes.UNAUTHORIZED,
                "Google token verification failed: invalid token payload",
              ),
            );
        }
        if (payload.email_verified !== true) {
          request.log.warn("[Auth] Google OAuth rejected: email is not verified");
          return reply
            .code(401)
            .send(
              createErrorResponse(
                ErrorCodes.UNAUTHORIZED,
                "Google email is not verified",
              ),
            );
        }
        const rawEmail = payload.email;
        if (!rawEmail) {
          return reply
            .code(400)
            .send(
              createErrorResponse(
                ErrorCodes.INVALID_REQUEST,
                "Email missing in Google token payload",
              ),
            );
        }

        const validated = normalizeAndValidateEmail(rawEmail);
        if (!validated) {
          return reply
            .code(400)
            .send(
              createErrorResponse(
                ErrorCodes.INVALID_REQUEST,
                "Invalid Google email address format",
              ),
            );
        }

        const { email, domain } = validated;

        const lockoutCount = await getGoogleAuthLockoutCount(email);
        if (lockoutCount >= env.AUTH_MAX_FAILED_ATTEMPTS) {
          request.log.warn(
            { email, lockoutCount },
            "[Auth] Google OAuth locked out due to too many failed attempts",
          );
          return reply
            .code(429)
            .send(
              createErrorResponse(
                ErrorCodes.UNAUTHORIZED,
                "Too many failed attempts. Try again later.",
              ),
            );
        }

        if (env.ALLOWED_EMAIL_DOMAINS.length > 0) {
          if (!domain || !env.ALLOWED_EMAIL_DOMAINS.includes(domain)) {
            await incrementGoogleAuthLockout(email);
            request.log.info(
              { email, domain },
              "[Auth] Google OAuth rejected: email domain not allowed",
            );
            // #904 — audit the rejection so unauthorized access attempts leave a
            // traceable record. Tokens are never written; only the domain and a
            // stable, non-sensitive account identifier are included.
            await logAuditEvent(
              "auth.google.domain_rejected",
              "google_oauth",
              "domain_check",
              {
                reason: "domain_not_allowed",
                domain: domain ?? null,
                // Partial-mask the local part so the entry is non-sensitive
                // but still useful for correlation across attempts.
                accountHint: email.replace(/^[^@]+/, (local) => local[0] + "***"),
              },
              request as unknown as AuditLogRequestLike,
            ).catch(() => {});
            return reply
              .code(403)
              .send(
                createErrorResponse(
                  ErrorCodes.INVALID_ORIGIN,
                  "Email domain not allowed",
                  { domain },
                ),
              );
          }
        }

        const tokenExpired =
          typeof payload.exp === "number" && Date.now() / 1000 > payload.exp;
        if (tokenExpired) {
          const tokenAgeMs = Date.now() - payload.exp! * 1000;
          await incrementGoogleAuthLockout(email);
          request.log.warn(
            { email, expiredMs: tokenAgeMs },
            "[Auth] Google OAuth rejected: token expired",
          );
          return reply
            .code(401)
            .send(
              createErrorResponse(
                ErrorCodes.UNAUTHORIZED,
                "Google token expired",
              ),
            );
        }

        request.log.info({ email }, "[Auth] Google OAuth accepted");

        await resetGoogleAuthLockout(email);

        let merchant = await prisma.merchant.findFirst({ where: { ownerId: email } });
        if (merchant && (merchant.deletedAt || merchant.status === "suspended")) {
          return reply
            .code(403)
            .send(createErrorResponse(ErrorCodes.FORBIDDEN, "Merchant account is unavailable"));
        }
        if (!merchant) {
          const merchantId = `google_${crypto.randomBytes(8).toString("hex")}`;
          merchant = await prisma.merchant.create({
            data: {
              id: merchantId,
              name: email.split("@")[0] + " Merchant",
              ownerId: email,
              settings: {},
            },
          });
        }

        const deviceInfo = `${getClientIp(request) || "unknown"} ${request.headers["user-agent"] ?? "unknown"}`;
        const jti = await createAuthSession(merchant.id, deviceInfo);
        const jwtToken = fastify.jwt.sign(
          { merchantId: merchant.id, ownerId: merchant.ownerId },
          { jti },
        );
        return reply.send({ token: jwtToken });
      } catch (err: any) {
        request.log.error({ err }, "[Auth] Google OAuth failed");
        return reply
          .code(401)
          .send(
            createErrorResponse(
              ErrorCodes.UNAUTHORIZED,
              "Google token verification failed",
            ),
          );
      }
    },
  );

  // #1193 — subscription ids are UUIDs from the indexer, but subscriptions
  // created before that migration carry legacy "wh_"-prefixed 32-hex ids.
  // Accept both so POST /api/webhooks/:id/test works for every subscription.
  const WEBHOOK_SUBSCRIPTION_ID_PATTERN =
    /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|wh_[0-9a-fA-F]{32})$/;

  const WebhookTestParams = z.object({
    id: z
      .string()
      .regex(
        WEBHOOK_SUBSCRIPTION_ID_PATTERN,
        "Invalid webhook id: must be a UUID or a legacy wh_<id>",
      ),
  });

  fastify.post<{ Params: { id: string } }>(
    "/api/webhooks/:id/test",
    {
      preValidation: [fastify.authenticate],
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: {
              type: "string",
              pattern: WEBHOOK_SUBSCRIPTION_ID_PATTERN.source,
            },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = WebhookTestParams.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.VALIDATION_ERROR,
              "Invalid webhook id: must be a UUID or a legacy wh_<id>",
            ),
          );
      }
      const { id } = parsed.data;
      const payload = request.user as MerchantJwtPayload;

      const existing = await prisma.webhookSubscription.findUnique({
        where: { id },
      });

      if (!existing) {
        return reply
          .code(404)
          .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Webhook subscription not found"));
      }

      if (existing.merchantId !== payload.merchantId) {
        return reply
          .code(403)
          .send(createErrorResponse(ErrorCodes.FORBIDDEN, "Forbidden"));
      }

      // Issue #909 — replay protection: throttle to one test per 30s per
      // (merchantId, webhookId) pair so the endpoint cannot be used to
      // flood a merchant's endpoint repeatedly.
      const replayKey = `webhook-test-throttle:${payload.merchantId}:${id}`;
      const REPLAY_TTL_MS = 30_000;
      try {
        const claimed = await redis.set(replayKey, '1', 'PX', REPLAY_TTL_MS, 'NX');
        if (claimed === null) {
          return reply
            .code(429)
            .header('Retry-After', '30')
            .send(createErrorResponse(ErrorCodes.RATE_LIMITED, 'Webhook test already in progress; please wait 30 seconds before retrying'));
        }
      } catch {
        // Redis failure must not block the test; proceed without throttle guard.
      }

      try {
        const testResult = await indexerClient.testWebhook(
          id,
          payload.merchantId,
          request.headers as Record<string, string | string[] | undefined>
        );
        if (!testResult) {
          return reply
            .code(503)
            .send(createErrorResponse(ErrorCodes.INTERNAL_ERROR, "Indexer service unavailable"));
        }
        if (testResult.statusCode && (testResult.statusCode === 400 || testResult.statusCode === 403)) {
          return reply.code(testResult.statusCode).send(testResult);
        }
        return reply.send(testResult);
      } catch (err) {
        if (err instanceof Error && err.message === 'NOT_FOUND') {
          return reply
            .code(404)
            .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Webhook subscription not found in indexer"));
        }
        request.log.error({ err, id }, "Failed to test webhook");
        return reply
          .code(500)
          .send(createErrorResponse(ErrorCodes.INTERNAL_ERROR, "Failed to test webhook"));
      }
    },
  );

  fastify.get(
    "/api/auth/sessions",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const merchantId = (request.user as any)?.merchantId;
      if (!merchantId) {
        return reply
          .code(401)
          .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, "Unauthorized"));
      }

      const sessions = await listAuthSessions(merchantId);
      return reply.send({ data: { sessions } });
    },
  );

  fastify.delete<{ Params: { jti: string } }>(
    "/api/auth/sessions/:jti",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const merchantId = (request.user as any)?.merchantId;
      const { jti } = request.params;

      if (!merchantId) {
        return reply
          .code(401)
          .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, "Unauthorized"));
      }

      const revoked = await revokeAuthSession(merchantId, jti);
      if (!revoked) {
        return reply
          .code(404)
          .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Session not found"));
      }

      return reply.send({ status: "revoked" });
    },
  );

  // Logout revokes the caller's own access token immediately: its jti is added
  // to the Redis blocklist (TTL = the token's remaining lifetime) and its
  // session record is dropped, so the authenticate hook rejects any further
  // use of that token well before its natural expiry (#478).
  fastify.post(
    "/api/auth/logout",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const payload = request.user as MerchantJwtPayload;
      const jti = payload.jti;
      const merchantId = payload.merchantId;

      if (!jti || !merchantId) {
        return reply
          .code(401)
          .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, "Unauthorized"));
      }

      const remainingLifetime =
        (payload.exp ?? 0) - Math.floor(Date.now() / 1000);
      if (remainingLifetime > 0) {
        await revokeJti(jti, remainingLifetime);
      }
      await revokeAuthSession(merchantId, jti);

      // #903 — expire any outstanding wallet challenge for this address so a
      // stale challenge cannot be replayed after the session ends. discard()
      // is a no-op when no challenge is outstanding, keeping logout idempotent.
      await walletChallenges.discard(merchantId).catch(() => {});

      return reply.send({ status: "logged_out" });
    },
  );

  // Merchants
  fastify.post<{ Body: z.infer<typeof CreateMerchantBody> }>(
    "/api/merchants",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const d = CreateMerchantBody.parse(request.body);
      const secret = d.secret || crypto.randomBytes(24).toString("hex");
      const secretHash = encryptField(hashSecret(secret));
      try {
        const merchant = await prisma.$transaction(async (tx) => {
          const created = await tx.merchant.create({
            data: {
              id: d.id,
              name: d.name,
              ownerId: d.ownerId,
              settings: (d.settings as any) ?? {},
              secretHash,
            },
          });
          await logAuditEvent(
            "merchant.created",
            "merchant",
            created.id,
            { before: null, after: created },
            request,
            tx as unknown as Parameters<typeof logAuditEvent>[5],
          );
          return created;
        });
        if (!d.secret) {
          fastify.log.warn(
            { merchantId: merchant.id },
            "Auto-generated merchant secret returned in response. This will only be shown once.",
          );
        }
        const { secretHash: _hash, ...safeMerchant } = merchant;
        return reply.code(201).send({ data: { merchant: safeMerchant, secret } });
      } catch (err: any) {
        if (
          err?.code === "P2002" ||
          (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
        ) {
          return reply
            .code(409)
            .send(
              createErrorResponse(
                ErrorCodes.CONFLICT,
                "Merchant already exists",
              ),
            );
        }
        throw err;
      }
    },
  );

  fastify.get<{ Params: { id: string } }>(
    "/api/merchants/:id",
    {
      preValidation: [fastify.authenticate],
    },
    async (
      request,
      reply,
    ): Promise<ApiResponse<Omit<Merchant, "secretHash">>> => {
      const { id } = request.params;
      const isServiceAuth = Boolean(request.headers["x-service-token"]);
      const payload = request.user as MerchantJwtPayload;

      const merchant = await prisma.merchant.findFirst({
        where: { id, deletedAt: null },
        select: {
          id: true,
          name: true,
          ownerId: true,
          createdAt: true,
          deletedAt: true,
          status: true,
          settings: true,
          kycStatus: true,
        },
      });
      if (!merchant) {
        reply.code(404);
        return createErrorResponse(
          ErrorCodes.NOT_FOUND,
          "Merchant not found",
        );
      }

      // Check authorization: service-auth can view any merchant, JWT callers only their own
      if (!isServiceAuth && payload.merchantId !== id) {
        reply.code(403);
        return createErrorResponse(
          ErrorCodes.FORBIDDEN,
          "You do not have access to this merchant",
        );
      }

      return { data: merchant };
    },
  );

  fastify.delete<{ Params: { id: string } }>(
    "/api/merchants/:id",
    {
      preValidation: [fastify.authenticate],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { id } = request.params;
      const payload = request.user as MerchantJwtPayload;
      const isServiceAuth = Boolean(request.headers["x-service-token"]);
      const isAdmin =
        isServiceAuth ||
        payload.merchantId === env.ADMIN_ADDRESS ||
        payload.merchantId === id;
      if (!isAdmin) {
        return reply
          .code(403)
          .send(createErrorResponse(ErrorCodes.FORBIDDEN, "Forbidden"));
      }
      const merchant = await prisma.merchant.findFirst({
        where: { id, deletedAt: null },
      });
      if (!merchant)
        return reply
          .code(404)
          .send(
            createErrorResponse(ErrorCodes.NOT_FOUND, "Merchant not found"),
          );

      await prisma.$transaction(async (tx) => {
        const updated = await tx.merchant.update({
          where: { id },
          data: { deletedAt: new Date() },
        });
        await logAuditEvent(
          "merchant.deleted",
          "merchant",
          updated.id,
          { before: merchant, after: updated },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );

        const cancelled = await tx.payment.updateMany({
          where: { merchantId: id, status: "initiated" },
          data: { status: "cancelled" },
        });
        await logAuditEvent(
          "payments.bulk-cancelled",
          "merchant",
          id,
          { before: null, after: { affectedCount: cancelled.count } },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );

        const failed = await tx.settlement.updateMany({
          where: { merchantId: id, status: "pending" },
          data: { status: "failed", completedAt: new Date() },
        });
        await logAuditEvent(
          "settlements.bulk-failed",
          "merchant",
          id,
          { before: null, after: { affectedCount: failed.count } },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );
      });

      return reply.code(200).send({ success: true });
    },
  );

  fastify.post<{ Params: { id: string } }>(
    "/api/merchants/:id/restore",
    {
      preValidation: [fastify.authenticate],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { id } = request.params;
      const merchant = await prisma.merchant.findUnique({ where: { id } });
      if (!merchant)
        return reply
          .code(404)
          .send(
            createErrorResponse(ErrorCodes.NOT_FOUND, "Merchant not found"),
          );
      const payload = request.user as MerchantJwtPayload;
      const isAdmin = payload.merchantId === env.ADMIN_ADDRESS;
      if (
        !isAdmin &&
        payload.merchantId !== id &&
        (!payload.ownerId || payload.ownerId !== merchant.ownerId)
      ) {
        return reply
          .code(403)
          .send(createErrorResponse(ErrorCodes.FORBIDDEN, "Forbidden"));
      }
      if (!merchant.deletedAt) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.INVALID_REQUEST,
              "Merchant is not soft-deleted",
            ),
          );
      }

      const restored = await prisma.$transaction(async (tx) => {
        const updated = await tx.merchant.update({
          where: { id },
          data: { deletedAt: null },
        });
        await logAuditEvent(
          "merchant.restored",
          "merchant",
          updated.id,
          { before: merchant, after: updated },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );
        return updated;
      });
      activeMerchantCache.invalidate(id);
      await redis.del(`merchant:${id}`).catch((err: unknown) => {
        request.log.warn(
          { err, merchantId: id },
          "Merchant cache invalidation failed (non-fatal)",
        );
      });

      const { secretHash: _hash, ...safeMerchant } = restored;
      return reply
        .code(200)
        .send({ success: true, merchant: safeMerchant });
    },
  );

  // #317 — Merchant account suspension without data deletion. A suspended
  // merchant stays readable (GET endpoints still work) but cannot create new
  // payments or settlements. Suspension/unsuspension is a service-to-service
  // operation, so it is guarded by service-auth (x-service-token).
  const suspendMerchant = async (id: string, status: "suspended" | "active", request: any) => {
    const merchant = await prisma.merchant.findFirst({
      where: { id, deletedAt: null },
    });
    if (!merchant)
      return {
        code: 404 as const,
        body: createErrorResponse(ErrorCodes.NOT_FOUND, "Merchant not found"),
      };

    const conflictMessage =
      status === "suspended"
        ? "Merchant is already suspended"
        : "Merchant is already active";
    // Retry-safe no-op: the merchant is already in the requested state, so
    // there is nothing to write and no audit event to emit. Uses a dedicated
    // code so operators can distinguish it from a malformed request; 409 is
    // preserved.
    if (merchant.status === status)
      return {
        code: 409 as const,
        body: createErrorResponse(
          ErrorCodes.MERCHANT_STATE_CONFLICT,
          conflictMessage,
          { current: merchant.status },
          request.id,
        ),
      };

    await prisma.$transaction(async (tx) => {
      const updated = await tx.merchant.update({
        where: { id },
        data: { status },
      });
      await logAuditEvent(
        status === "suspended" ? "merchant.suspended" : "merchant.unsuspended",
        "merchant",
        updated.id,
        { before: merchant, after: updated },
        request,
        tx as unknown as Parameters<typeof logAuditEvent>[5],
      );
    });
    activeMerchantCache.invalidate(id);

    // #744 — Invalidate cached merchant data so the suspended/unsuspended
    // status is visible to read paths immediately.
    await redis.del(`merchant:${id}`).catch((err: unknown) => {
      request.log.warn({ err, merchantId: id }, "Merchant cache invalidation failed (non-fatal)");
    });

    const updated = await prisma.merchant.findUnique({ where: { id } });
    const { secretHash: _hash, ...safeMerchant } = updated!;
    return { code: 200 as const, body: { data: safeMerchant } };
  };

  fastify.post<{ Params: { id: string } }>(
    "/api/merchants/:id/suspend",
    {
      preValidation: [fastify.serviceAuth],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { id } = request.params;
      const result = await suspendMerchant(id, "suspended", request);
      return reply.code(result.code).send(result.body);
    },
  );

  fastify.post<{ Params: { id: string } }>(
    "/api/merchants/:id/unsuspend",
    {
      preValidation: [fastify.serviceAuth],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { id } = request.params;
      const result = await suspendMerchant(id, "active", request);
      return reply.code(result.code).send(result.body);
    },
  );

  // Update per-merchant settings (fee rules, tier). Merges into existing settings so
  // a partial update does not wipe unrelated keys. The settlement engine reads
  // settings.feeBps from here when computing fees.
  fastify.patch<{
    Params: { id: string };
    Body: z.infer<typeof updateMerchantSettingsBody>;
  }>(
    "/api/merchants/:id/settings",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const d = updateMerchantSettingsBody.parse(request.body);

      // Reject attempts to set kycStatus via the merchant settings endpoint
      if ("kycStatus" in (request.body as Record<string, unknown>)) {
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.UNAUTHORIZED,
              "kycStatus cannot be updated via this endpoint",
            ),
          );
      }

      const { id } = request.params;
      const merchant = await prisma.merchant.findFirst({
        where: { id, deletedAt: null },
      });
      if (!merchant)
        return reply
          .code(404)
          .send(
            createErrorResponse(ErrorCodes.NOT_FOUND, "Merchant not found"),
          );
      const payload = request.user as MerchantJwtPayload;
      const isAdmin = payload.merchantId === env.ADMIN_ADDRESS;
      if (
        !isAdmin &&
        payload.merchantId !== id &&
        (!payload.ownerId || payload.ownerId !== merchant.ownerId)
      ) {
        return reply
          .code(403)
          .send(createErrorResponse(ErrorCodes.FORBIDDEN, "Forbidden"));
      }

      const currentSettings = (merchant.settings ?? {}) as Record<
        string,
        unknown
      >;
      const nextSettings = { ...currentSettings, ...d };

      const updated = await prisma.$transaction(async (tx) => {
        const merchantUpdate = await tx.merchant.update({
          where: { id },
          data: { settings: nextSettings as object },
        });
        await logAuditEvent(
          "merchant.updated",
          "merchant",
          merchantUpdate.id,
          { before: merchant, after: merchantUpdate },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );
        return merchantUpdate;
      });
      activeMerchantCache.invalidate(id);

      // #744 — Invalidate cached merchant data so updated settings are
      // visible to read paths immediately.
      await redis.del(`merchant:${id}`).catch((err: unknown) => {
        request.log.warn({ err, merchantId: id }, "Merchant cache invalidation failed (non-fatal)");
      });

      const { secretHash: _hash, ...safeMerchant } = updated;
      return reply.code(200).send({ data: { merchant: safeMerchant } });
    },
  );

  // Admin-only: update merchant KYC status
  fastify.patch<{
    Params: { id: string };
    Body: z.infer<typeof UpdateMerchantKycBody>;
  }>(
    "/api/admin/merchants/:id/kyc",
    {
      preValidation: [fastify.serviceAuth],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const d = UpdateMerchantKycBody.parse(request.body);
      const { id } = request.params;

      const merchant = await prisma.merchant.findFirst({
        where: { id, deletedAt: null },
      });
      if (!merchant)
        return reply
          .code(404)
          .send(
            createErrorResponse(ErrorCodes.NOT_FOUND, "Merchant not found"),
          );

      const updated = await prisma.$transaction(async (tx) => {
        const merchantUpdate = await tx.merchant.update({
          where: { id },
          data: { kycStatus: d.kycStatus },
        });
        await logAuditEvent(
          "merchant.kyc.updated",
          "merchant",
          merchantUpdate.id,
          {
            before: { kycStatus: merchant.kycStatus },
            after: { kycStatus: merchantUpdate.kycStatus },
          },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );
        return merchantUpdate;
      });

      activeMerchantCache.invalidate(id);

      // Invalidate cached merchant data so the updated KYC status is visible immediately
      await redis.del(`merchant:${id}`).catch((err: unknown) => {
        request.log.warn({ err, merchantId: id }, "Merchant cache invalidation failed (non-fatal)");
      });

      return reply.code(200).send({ data: { merchant: updated } });
    },
  );

  // Payments
  fastify.post<{ Body: z.infer<typeof CreatePaymentBody> }>(
    "/api/payments",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 300, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      // ── 1. Parse and validate request body ──────────────────────────────────────
      let d: z.infer<typeof CreatePaymentBody>;
      try {
        d = CreatePaymentBody.parse(request.body);
      } catch (err) {
        if (err instanceof z.ZodError) {
          const isPrecisionError = err.errors.some(
            (issue) => issue.message === AMOUNT_PRECISION_ERROR,
          );
          return reply
            .code(isPrecisionError ? 422 : 400)
            .send(
              createErrorResponse(
                ErrorCodes.VALIDATION_ERROR,
                isPrecisionError
                  ? "Amount has too many decimal places for the selected asset"
                  : "Invalid payment request",
                err.errors,
              ),
            );
        }
        throw err;
      }

      // ── 1b. Merchant must exist, be active (not soft-deleted) and not suspended ──
      const merchant = await getCachedMerchant(
        d.merchantId,
        activeMerchantCache,
        (id) => prisma.merchant.findFirst({ where: { id, deletedAt: null } }),
      );
      if (!merchant) {
        return reply
          .code(404)
          .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Merchant not found"));
      }
      if (merchant.status === "suspended") {
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.MERCHANT_SUSPENDED,
              "Merchant is suspended",
            ),
          );
      }

      // ── 1c. Authenticated merchant must own the supplied payer context (#899) ──
      const callerOwnerId = (request.user as MerchantJwtPayload | undefined)?.ownerId;
      const callerMerchantId = (request.user as MerchantJwtPayload | undefined)?.merchantId;
      const isAdmin = callerMerchantId === env.ADMIN_ADDRESS;

      if (!isAdmin && (!callerOwnerId || callerOwnerId !== merchant.ownerId)) {
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.FORBIDDEN,
              "Authenticated merchant does not own the supplied payer context",
            ),
          );
      }

      // ── 2. Read and validate optional Idempotency-Key header ────────────────────
      const idempotencyKey = readIdempotencyKey(request);

      if (
        idempotencyKey !== null &&
        idempotencyKey.length > IDEMPOTENCY_KEY_MAX_LEN
      ) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.VALIDATION_ERROR,
              "Idempotency-Key must not exceed 255 characters",
            ),
          );
      }

      // #1259: scoped by merchantId (buildPaymentIdempotencyKey), matching
      // settlement-engine's own convention, so two merchants can never
      // collide on the same client-chosen key string.
      const scopedIdempotencyKey = idempotencyKey
        ? buildPaymentIdempotencyKey(d.merchantId, idempotencyKey)
        : null;
      const payloadHash = scopedIdempotencyKey
        ? computePaymentPayloadHash({
            merchantId: d.merchantId,
            payerId: d.payerId,
            amount: d.amount,
            asset: d.asset,
            reference: d.reference,
            convertTo: d.convertTo,
          })
        : null;
      const idempotencyPayloadMismatch = () =>
        reply
          .code(409)
          .send(
            createErrorResponse(
              "IDEMPOTENCY_PAYLOAD_MISMATCH",
              "Idempotency-Key was already used with different request parameters",
            ),
          );

      // ── 3. Idempotency check: look for a non-expired record with the same key ───
      // Checked before the FX quote fetch below so a cache hit never incurs
      // an unnecessary upstream call.
      if (scopedIdempotencyKey !== null) {
        const existing = await prisma.payment.findFirst({
          where: {
            merchantId: d.merchantId,
            idempotencyKey: scopedIdempotencyKey,
            idempotencyKeyExpiresAt: { gt: new Date() },
          },
        });

        if (existing) {
          const storedHash = await redis
            .get(paymentIdempotencyHashKey(scopedIdempotencyKey))
            .catch(() => null);
          if (storedHash && payloadHash && storedHash !== payloadHash) {
            return idempotencyPayloadMismatch();
          }
          request.log.info(
            { idempotencyKey, paymentId: existing.id },
            "Idempotency hit — returning cached payment",
          );
          // Echo back the client's raw key, not the merchant-scoped value
          // stored internally in the DB column.
          return reply.code(200).send({ data: { ...existing, idempotencyKey } });
        }
      }

      // ── 4. Create the payment (with idempotency fields when a key was supplied) ──
      const idempotencyKeyExpiresAt = idempotencyKey
        ? new Date(Date.now() + IDEMPOTENCY_TTL_MS)
        : null;
      const paymentId = "pay_" + crypto.randomUUID().replace(/-/g, "");

      let fxQuote: Awaited<ReturnType<typeof fxClient.getQuote>> = null;
      if (d.convertTo) {
        try {
          fxQuote = await fxClient.getQuote(
            { from: d.asset, to: d.convertTo, amount: d.amount },
            request.headers,
          );
        } catch (err) {
          if (err instanceof UpstreamReadTimeoutError) {
            request.log.warn(
              { service: err.service, endpoint: err.endpoint },
              "fx-service read timeout — no cached quote available, returning 503",
            );
            return reply
              .code(503)
              .header("Retry-After", "5")
              .send(
                createErrorResponse(
                  ErrorCodes.GATEWAY_TIMEOUT,
                  "FX service temporarily unavailable, please retry",
                ),
              );
          }
          throw err;
        }
      }

      // #1259: adopts the shared withIdempotency helper (Redis NX claim,
      // guarded create, P2002-winner fallback) instead of hand-rolled
      // create/catch logic.
      const outcome = await withIdempotency({
        key: scopedIdempotencyKey,
        redis,
        redisTtlSeconds: IDEMPOTENCY_TTL_SECONDS,
        // Settlement dialect: the claim value is the new record's id, so a
        // race loser resolves the winner's full record via resolveClaim,
        // then this route does its own payload-hash comparison (stored
        // separately via paymentIdempotencyHashKey) rather than relying on
        // withIdempotency's own claimValue-vs-payloadHash check.
        claimValue: paymentId,
        lookupExisting: scopedIdempotencyKey
          ? () =>
              prisma.payment.findFirst({
                where: {
                  idempotencyKey: scopedIdempotencyKey,
                  idempotencyKeyExpiresAt: { gt: new Date() },
                },
              })
          : undefined,
        resolveClaim: (storedId) =>
          prisma.payment.findUnique({ where: { id: storedId } }),
        create: () =>
          prisma.$transaction(async (tx) => {
            const created = await tx.payment.create({
              data: {
                id: paymentId,
                merchantId: d.merchantId,
                payerId: d.payerId,
                amount: d.amount,
                asset: d.asset,
                reference: d.reference,
                status: "initiated",
                idempotencyKey: scopedIdempotencyKey ?? undefined,
                idempotencyKeyExpiresAt: idempotencyKeyExpiresAt ?? undefined,
              },
            });
            await logAuditEvent(
              "payment.created",
              "payment",
              created.id,
              { before: null, after: created },
              request,
              tx as unknown as Parameters<typeof logAuditEvent>[5],
            );
            return created;
          }),
        isUniqueViolation: (err) =>
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === "P2002",
      });

      const payment = outcome.result;

      if (outcome.deduped) {
        if (scopedIdempotencyKey && payloadHash) {
          const storedHash = await redis
            .get(paymentIdempotencyHashKey(scopedIdempotencyKey))
            .catch(() => null);
          if (storedHash && storedHash !== payloadHash) {
            return idempotencyPayloadMismatch();
          }
        }
        request.log.info(
          { idempotencyKey, paymentId: payment.id, source: outcome.source },
          "Idempotency race lost — returning winner",
        );
        return reply.code(200).send({ data: { ...payment, idempotencyKey } });
      }

      // Fresh create: store the payload hash for future mismatch detection.
      if (scopedIdempotencyKey && payloadHash) {
        await redis
          .set(
            paymentIdempotencyHashKey(scopedIdempotencyKey),
            payloadHash,
            "EX",
            IDEMPOTENCY_TTL_SECONDS,
          )
          .catch(() => undefined);
      }

      request.log.info(
        { idempotencyKey, paymentId: payment.id },
        idempotencyKey
          ? "Idempotency miss — payment created"
          : "Payment created (no idempotency key)",
      );

      /* after successful payment commit: */
      await domainEvents
        .add(
          "payment.created",
          {
            type: "payment.created",
            id: payment.id,
            merchantId: payment.merchantId,
            amount: payment.amount,
            asset: payment.asset,
            traceId: (request as unknown as { traceId?: string }).traceId,
            occurredAt: new Date().toISOString(),
          },
          { removeOnComplete: 10_000 },
        )
        .catch((err: unknown) => {
          request.log.warn(
            { err, paymentId: payment.id },
            "Domain event emit failed (non-fatal)",
          );
        });

      // Echo back the client's raw key, not the merchant-scoped value stored
      // internally in the DB column.
      if (d.convertTo) {
        return reply.code(201).send({ data: { ...payment, idempotencyKey, fxQuote } });
      }

      return reply.code(201).send({ data: { ...payment, idempotencyKey } });
    },
  );

  // Payments listing — merchant-scoped and paginated, mirroring /api/settlements.
  //
  // Authorization: service-to-service callers (x-service-token) may pass
  // merchantId to filter across merchants. Merchant-authenticated callers
  // (JWT) are always scoped to their own merchantId.
  //
  // Optional bulk event enrichment (?includeEvents=true, #553): the naive
  // approach of enriching each payment individually calls the indexer once
  // per payment, so listing latency scales with page size. Instead this
  // batches the lookup by the *unique* merchantIds present on the page —
  // for the common merchant-scoped case that's a single indexer call no
  // matter how many payments are returned — and reuses each result across
  // every payment for that merchant.
  fastify.get<{
    Querystring: z.infer<typeof PaymentListQuery> & { merchantId?: string };
  }>(
    "/api/payments",
    {
      preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
        if (request.headers["x-service-token"]) {
          await fastify.serviceAuth(request, reply);
          return;
        }
        await fastify.authenticate(request, reply);
      },
      // The OpenAPI schema below is also used by Fastify for validation; keep
      // the Zod parser as the single source of the error envelope.
      attachValidation: true,
      config: { rateLimit: { max: 100, timeWindow: "1 minute" } },
      schema: paymentsListRouteSchema,
    },
    async (request, reply) => {
      if (request.validationError) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.VALIDATION_ERROR,
              request.validationError.message,
              request.validationError.validation,
              request.id,
            ),
          );
      }
      const query = PaymentListQuery.parse(request.query);
      const { status, from, to, limit, page, includeEvents, includeDeleted } = query;
      // #1195 — validate event pagination and forward it to the indexer so the
      // requested window is paged server-side rather than sliced from whatever
      // the indexer happens to return first.
      const { eventPage, eventLimit } = z
        .object({
          eventPage: z.coerce.number().int().min(1).default(1),
          eventLimit: z.coerce.number().int().min(1).max(100).default(10),
        })
        .parse(request.query);
      const requestedMerchantId = (request.query as { merchantId?: string })
        .merchantId;

      const isServiceAuth = Boolean(request.headers["x-service-token"]);
      if (includeDeleted && !isServiceAuth) {
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.FORBIDDEN,
              "includeDeleted is restricted to admin callers",
              { field: "includeDeleted" },
            ),
          );
      }
      const scopedMerchantId = isServiceAuth
        ? requestedMerchantId
        : (request.user as { merchantId?: string } | undefined)?.merchantId;

      const where: any = {};
      if (scopedMerchantId) {
        where.merchantId = scopedMerchantId;
      }
      if (status) {
        where.status = status;
      }
      if (from || to) {
        where.createdAt = {};
        if (from) where.createdAt.gte = new Date(from);
        if (to) where.createdAt.lte = new Date(to);
      }
      // #914 — payments are associated with a merchant, and a merchant's
      // soft delete is the only soft-delete state a payment can inherit.
      // The default listing hides those rows; the admin-only flag opts in.
      if (!includeDeleted) {
        where.merchant = { deletedAt: null };
      }

      const [records, total] = await Promise.all([
        prisma.payment.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take: limit,
          skip: (page - 1) * limit,
        }),
        prisma.payment.count({ where }),
      ]);

      if (!includeEvents || records.length === 0) {
        return reply.send({
          data: records,
          pagination: buildPaginationMeta(page, limit, total),
        });
      }

      // One indexer call per unique merchantId on the page, not per payment.
      const uniqueMerchantIds = [
        ...new Set(records.map((p: { merchantId: string }) => p.merchantId)),
      ];
      const eventsByMerchant = new Map(
        await Promise.all(
          uniqueMerchantIds.map(async (merchantId) => {
            const events = await indexerClient.getPaymentEvents(
              merchantId,
              request.headers,
              { page: eventPage, limit: eventLimit },
            );
            return [merchantId, events] as const;
          }),
        ),
      );

      const data = records.map((payment: { merchantId: string }) => {
        const allEvents = eventsByMerchant.get(payment.merchantId) ?? null;
        if (!allEvents || allEvents.length === 0) {
          return { ...payment, events: null };
        }
        // The indexer pages with the forwarded eventPage/eventLimit, so the
        // returned events already are the requested window. Slice only when a
        // response arrives unpaged (larger than one requested page).
        const paginatedEvents =
          allEvents.length > eventLimit
            ? allEvents.slice((eventPage - 1) * eventLimit, eventPage * eventLimit)
            : allEvents;
        return {
          ...payment,
          events: paginatedEvents,
          eventsMeta: {
            total: allEvents.length,
            page: eventPage,
            limit: eventLimit,
          },
        };
      });

      return reply.send({
        data,
        pagination: buildPaginationMeta(page, limit, total),
      });
    },
  );

  fastify.get<{
    Params: { id: string };
    Querystring: { includeEvents?: string };
  }>(
    "/api/payments/:id",
    { preValidation: [fastify.authenticate] },
    async (request, reply) => {
      const { id } = request.params;
      const payment = await prisma.payment.findUnique({ where: { id } });
      if (!payment)
        return reply
          .code(404)
          .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Payment not found"));

      // Optional on-chain event enrichment (?includeEvents=true). The indexer is an
      // enrichment source only: if it is unavailable, `events` is null and the
      // payment is still returned so the endpoint never fails on indexer issues.
      if (request.query.includeEvents === "true") {
        // Forward tracing headers so the indexer call is part of the same trace (#118).
        const events = await indexerClient.getPaymentEvents(
          payment.merchantId,
          request.headers,
        );
        return { data: { ...payment, events } };
      }

      return { data: payment };
    },
  );

  // GET /api/payments/:id/events — ordered on-chain event trail for one payment.
  //
  // Ownership: only the payment's merchant (or the configured admin) may read
  // the events. Non-owning callers receive the same 404 as an unknown id so the
  // endpoint cannot be used to probe which payment ids exist.
  //
  // Indexer availability: the client call is bounded by the indexer timeout and
  // resolves to null on timeout/network/non-2xx. That surfaces as a structured
  // 503 with Retry-After — never a fabricated empty trail — so callers can tell
  // "no events" apart from "event index is down".
  fastify.get<{
    Params: { id: string };
    Querystring: { page?: number; limit?: number; cursor?: string };
  }>(
    "/api/payments/:id/events",
    {
      preValidation: [fastify.authenticate],
      config: { rateLimit: { max: 100, timeWindow: "1 minute" } },
      schema: paymentEventsRouteSchema,
    },
    async (request, reply) => {
      const { id } = request.params;
      const payment = await prisma.payment.findUnique({ where: { id } });
      if (!payment) {
        return reply
          .code(404)
          .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Payment not found"));
      }

      const requesterMerchantId = (request.user as { merchantId?: string })
        ?.merchantId;
      const ownsPayment = requesterMerchantId === payment.merchantId;
      const isAdmin = requesterMerchantId === env.ADMIN_ADDRESS;
      if (!ownsPayment && !isAdmin) {
        // Deliberately 404 rather than 403: a 403 would confirm that the
        // payment id belongs to another merchant.
        return reply
          .code(404)
          .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Payment not found"));
      }

      const { page, limit, cursor } = request.query;
      const events = await indexerClient.getPaymentEvents(
        payment.merchantId,
        request.headers,
        { page, limit, cursor },
      );
      if (events === null) {
        // Do not return [] — that would claim the payment has no event trail
        // when the indexer is simply unreachable.
        return reply
          .code(503)
          .header("Retry-After", "5")
          .send(
            createErrorResponse(
              ErrorCodes.GATEWAY_TIMEOUT,
              "Event index unavailable, please retry",
              { service: "indexer", retryAfterSeconds: 5 },
            ),
          );
      }

      const paymentEvents = events
        .filter((event) => eventBelongsToPayment(event, id))
        .sort(comparePaymentEvents);

      return reply.send({ data: paymentEvents });
    },
  );

  // Enforce valid status transitions. The DB enum and Prisma allow any status, so
  // this route is the single place that guards the payment state machine.
  fastify.patch<{
    Params: { id: string };
    Body: z.infer<typeof UpdatePaymentStatusBody>;
  }>(
    "/api/payments/:id/status",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 300, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const d = UpdatePaymentStatusBody.parse(request.body);

      const { id } = request.params;
      const payment = await prisma.payment.findUnique({ where: { id } });
      if (!payment)
        return reply
          .code(404)
          .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Payment not found"));

      const allowed = PAYMENT_STATUS_TRANSITIONS[payment.status] ?? [];
      if (
        !isValidTransition(PAYMENT_STATUS_TRANSITIONS, payment.status, d.status)
      ) {
        return reply.code(422).send(
          createErrorResponse(
            ErrorCodes.VALIDATION_ERROR,
            "Invalid status transition",
            {
              from: payment.status,
              to: d.status,
              allowedTransitions: allowed,
            },
          ),
        );
      }

      const updated = await prisma.$transaction(async (tx) => {
        const paymentUpdate = await tx.payment.update({
          where: { id },
          data: { status: d.status },
        });
        await logAuditEvent(
          "payment.status.changed",
          "payment",
          paymentUpdate.id,
          { before: payment, after: paymentUpdate },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );
        return paymentUpdate;
      });
      return reply.send({ data: updated });
    },
  );

  // Bulk-cancel initiated payments belonging to the authenticated merchant.
  //
  // Replay safety (#917): when the caller supplies an Idempotency-Key, the
  // summary is stored in the existing Redis idempotency namespace for the same
  // 24h TTL as payment/settlement keys. A retry with the same key returns the
  // stored summary verbatim instead of recomputing over already-cancelled rows,
  // so operators see the same per-item statuses and totals. Redis expiry is the
  // cleanup mechanism for these summaries (no new table).
  fastify.post<{ Body: z.infer<typeof BulkCancelPaymentsBody> }>(
    "/api/payments/bulk-cancel",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const d = BulkCancelPaymentsBody.parse(request.body);
      const merchantId = (request.user as any).merchantId as string;
      const idempotencyKey = readIdempotencyKey(request);

      if (
        idempotencyKey !== null &&
        idempotencyKey.length > IDEMPOTENCY_KEY_MAX_LEN
      ) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.VALIDATION_ERROR,
              "Idempotency-Key must not exceed 255 characters",
            ),
          );
      }

      const summaryKey =
        idempotencyKey !== null
          ? `${BULK_CANCEL_IDEMPOTENCY_KEY_PREFIX}${idempotencyKey}`
          : null;

      if (summaryKey) {
        try {
          const cached = await redis.get(summaryKey);
          if (cached) {
            try {
              const replayed = JSON.parse(cached);
              if (replayed && typeof replayed === "object") {
                request.log.info(
                  { idempotencyKey },
                  "Bulk-cancel idempotency hit — replaying stored summary",
                );
                return reply.code(200).send(replayed);
              }
            } catch (err) {
              request.log.warn(
                { err, idempotencyKey },
                "Ignoring unparseable bulk-cancel idempotency summary",
              );
            }
          }
        } catch (err) {
          // Redis-down: fall through and perform the cancel. The summary will
          // not be replayable, but the operation must not be blocked.
          request.log.warn(
            { err, idempotencyKey },
            "Bulk-cancel idempotency lookup failed — proceeding without replay",
          );
        }
      }

      // Redis lock to serialize operations on the same idempotency key and avoid
      // concurrent duplicate cancellation transactions.
      const lockKey = idempotencyKey
        ? `${BULK_CANCEL_LOCK_PREFIX}${idempotencyKey}:lock`
        : null;
      const lockToken = lockKey ? crypto.randomUUID() : null;
      let lockAcquired = false;

      if (lockKey && lockToken) {
        try {
          const res = await redis.set(
            lockKey,
            lockToken,
            "PX",
            BULK_CANCEL_LOCK_TTL_MS,
            "NX",
          );
          if (res !== "OK" && res !== true && res !== "1") {
            return reply
              .code(409)
              .send(
                createErrorResponse(
                  ErrorCodes.CONCURRENCY_EXCEEDED,
                  "A bulk-cancel operation with this idempotency key is already in progress",
                ),
              );
          }
          lockAcquired = true;
        } catch (err) {
          request.log.warn(
            { err, idempotencyKey },
            "Failed to acquire Redis lock for bulk-cancel — proceeding without lock",
          );
        }
      }

      try {
        // Deduplicate IDs. The per-item result list mirrors this deduplicated,
        // input-ordered set so summary shape is stable across replays.
        const uniqueIds = [...new Set(d.paymentIds)];

        const payments = await prisma.payment.findMany({
          where: { id: { in: uniqueIds } },
        });

        const paymentMap = new Map(payments.map((p) => [p.id, p]));

        const cancelledIds: string[] = [];
        const skippedIds: string[] = [];
        const errorIds: string[] = [];
        const toCancelIds: string[] = [];
        const items: {
          id: string;
          status: "cancelled" | "skipped" | "error";
          reason?: string;
        }[] = [];

        for (const id of uniqueIds) {
          const payment = paymentMap.get(id);
          if (!payment) {
            skippedIds.push(id);
            items.push({ id, status: "skipped", reason: "not_found" });
            continue;
          }
          if (payment.merchantId !== merchantId) {
            skippedIds.push(id);
            items.push({ id, status: "skipped", reason: "not_owned" });
            continue;
          }
          if (payment.status === "cancelled") {
            // A retry (or a fresh-key replay) must report an already-cancelled
            // payment as cancelled, not as an error/skip.
            cancelledIds.push(id);
            items.push({ id, status: "cancelled" });
            continue;
          }
          if (payment.status !== "initiated") {
            skippedIds.push(id);
            items.push({
              id,
              status: "skipped",
              reason: `status:${payment.status}`,
            });
            continue;
          }
          cancelledIds.push(id);
          toCancelIds.push(id);
          items.push({ id, status: "cancelled" });
        }

        if (toCancelIds.length > 0) {
          await prisma.$transaction(async (tx) => {
            for (const id of toCancelIds) {
              const before = paymentMap.get(id)!;
              const updated = await tx.payment.update({
                where: { id },
                data: { status: "cancelled" },
              });
              await logAuditEvent(
                "payment.status.changed",
                "payment",
                id,
                { before, after: updated },
                request,
                tx as unknown as Parameters<typeof logAuditEvent>[5],
              );
            }
          });
        }

        const summary = {
          cancelled: cancelledIds.length,
          skipped: skippedIds.length,
          errors: errorIds.length,
          cancelledIds,
          skippedIds,
          errorIds,
          items,
        };

        if (summaryKey) {
          try {
            await redis.set(
              summaryKey,
              JSON.stringify(summary),
              "EX",
              IDEMPOTENCY_TTL_SECONDS,
            );
          } catch (err) {
            request.log.warn(
              { err, idempotencyKey },
              "Failed to persist bulk-cancel idempotency summary",
            );
          }
        }

        return reply.code(200).send(summary);
      } finally {
        if (lockAcquired && lockKey && lockToken) {
          try {
            if (typeof redis.eval === "function") {
              await redis.eval(
                BULK_CANCEL_RELEASE_LOCK_SCRIPT,
                1,
                lockKey,
                lockToken,
              );
            } else {
              const current = await redis.get(lockKey);
              if (current === lockToken) {
                await redis.del(lockKey);
              }
            }
          } catch (err) {
            request.log.warn(
              { err, idempotencyKey },
              "Failed to release bulk-cancel Redis lock",
            );
          }
        }
      }
    },
  );

  fastify.patch<{
    Params: { id: string };
    Body: z.infer<typeof UpdateSettlementStatusBody>;
  }>(
    "/api/settlements/:id/status",
    {
      preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
        if (request.headers["x-service-token"]) {
          await fastify.serviceAuth(request, reply);
          return;
        }
        await fastify.authenticate(request, reply);
      },
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      let d;
      try {
        d = UpdateSettlementStatusBody.parse(request.body);
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply
            .code(400)
            .send(
              createErrorResponse(
                ErrorCodes.VALIDATION_ERROR,
                "Invalid request body",
                error.issues.map((issue) => ({
                  path: issue.path,
                  message: issue.message,
                })),
              ),
            );
        }
        throw error;
      }

      const { id } = request.params;
      const settlement = await prisma.settlement.findUnique({ where: { id } });
      if (!settlement)
        return reply
          .code(404)
          .send(
            createErrorResponse(ErrorCodes.NOT_FOUND, "Settlement not found"),
          );

      const isServiceAuth = Boolean(request.headers["x-service-token"]);
      const callerMerchantId =
        (request as any).merchantId ??
        (request.user as MerchantJwtPayload | undefined)?.merchantId;
      const isAdmin = callerMerchantId === env.ADMIN_ADDRESS;

      if (!isServiceAuth && !isAdmin) {
        if (!callerMerchantId || callerMerchantId !== settlement.merchantId) {
          return reply
            .code(403)
            .send(
              createErrorResponse(
                ErrorCodes.FORBIDDEN,
                "You do not have access to this settlement",
              ),
            );
        }
      }

      const allowed = SETTLEMENT_STATUS_TRANSITIONS[settlement.status] ?? [];
      if (
        !isValidTransition(
          SETTLEMENT_STATUS_TRANSITIONS,
          settlement.status,
          d.status,
        )
      ) {
        return reply.code(422).send(
          createErrorResponse(
            ErrorCodes.VALIDATION_ERROR,
            "Invalid status transition",
            {
              from: settlement.status,
              to: d.status,
              allowedTransitions: allowed,
            },
          ),
        );
      }

      const updated = await prisma.$transaction(async (tx) => {
        const settlementUpdate = await tx.settlement.update({
          where: { id },
          data: {
            status: d.status,
            ...(d.status === "completed" || d.status === "failed"
              ? { completedAt: new Date() }
              : {}),
          },
        });
        await logAuditEvent(
          "settlement.status.changed",
          "settlement",
          settlementUpdate.id,
          { before: settlement, after: settlementUpdate },
          request,
          tx as unknown as Parameters<typeof logAuditEvent>[5],
        );
        return settlementUpdate;
      });
      return reply.send({ data: updated });
    },
  );

  // Settlements
  //
  // Service-auth callers may pass merchantId across merchants. Merchant JWTs
  // are scoped to their merchant, except an admin JWT may request deleted
  // settlements across merchants.
  fastify.get<{
    Querystring: z.infer<typeof SettlementListQuery> & { merchantId?: string };
  }>(
    "/api/settlements",
    {
      preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
        if (request.headers["x-service-token"]) {
          await fastify.serviceAuth(request, reply);
          return;
        }
        await fastify.authenticate(request, reply);
      },
      config: { rateLimit: { max: 100, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const query = SettlementListQuery.parse(request.query);
      const {
        status,
        from,
        to,
        limit,
        page,
        startDate,
        endDate,
        includeDeleted,
      } = query;
      const requestedMerchantId = (request.query as { merchantId?: string })
        .merchantId;

      const isServiceAuth = Boolean(request.headers["x-service-token"]);
      const jwtMerchantId = (
        request.user as { merchantId?: string } | undefined
      )?.merchantId;
      const isAdminJwt = jwtMerchantId === env.ADMIN_ADDRESS;
      if (includeDeleted && !isServiceAuth && !isAdminJwt) {
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.FORBIDDEN,
              "includeDeleted is restricted to admin callers",
              { field: "includeDeleted" },
            ),
          );
      }
      const scopedMerchantId =
        isServiceAuth || (isAdminJwt && includeDeleted)
          ? requestedMerchantId
          : jwtMerchantId;

      const where: any = {};
      if (scopedMerchantId) {
        where.merchantId = scopedMerchantId;
      }
      if (status) {
        where.status = status;
      }
      const effectiveFrom = startDate ?? from;
      const effectiveTo = endDate ?? to;
      if (effectiveFrom || effectiveTo) {
        where.initiatedAt = {};
        if (effectiveFrom) {
          where.initiatedAt.gte = new Date(effectiveFrom);
        }
        if (effectiveTo) {
          where.initiatedAt.lte = new Date(effectiveTo);
        }
      }

      // Exclude settlements belonging to soft-deleted merchants unless explicitly requested.
      if (!includeDeleted) {
        where.merchant = { deletedAt: null };
      }

      const [records, total] = await Promise.all([
        prisma.settlement.findMany({
          where,
          orderBy: { initiatedAt: "desc" },
          take: limit,
          skip: (page - 1) * limit,
        }),
        prisma.settlement.count({ where }),
      ]);

      return {
        data: records,
        pagination: buildPaginationMeta(page, limit, total),
      };
    },
  );

  fastify.post<{ Body: z.infer<typeof CreateSettlementBody> }>(
    "/api/settlements",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const d = CreateSettlementBody.parse(request.body);
      const callerMerchantId =
        (request as any).merchantId ??
        (request.user as MerchantJwtPayload | undefined)?.merchantId;
      const isAdmin = callerMerchantId === env.ADMIN_ADDRESS;

      if (!isAdmin && (!callerMerchantId || callerMerchantId !== d.merchantId)) {
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.FORBIDDEN,
              "You do not have access to create settlements for this merchant",
            ),
          );
      }

      const merchant = await prisma.merchant.findFirst({
        where: { id: d.merchantId, deletedAt: null },
      });

      if (!merchant) {
        return reply
          .code(404)
          .send(
            createErrorResponse(ErrorCodes.NOT_FOUND, "Merchant not found"),
          );
      }

      // #317 — suspended merchants cannot create new settlements
      if (merchant.status === "suspended") {
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.MERCHANT_SUSPENDED,
              "Merchant is suspended",
            ),
          );
      }

      const settings = merchant.settings as
        | {
            webhookUrl?: string;
            minSettlementAmount?: string;
            maxSettlementAmount?: string;
            dailySettlementLimit?: string;
          }
        | null
        | undefined;

      // Normalize to items array (backward compatibility: single amount/asset becomes single-item batch)
      const items =
        d.items ||
        (d.amount && d.asset ? [{ amount: d.amount, asset: d.asset }] : []);

      // #319 — Validate each asset against SupportedAsset table
      // #716 — Collapse per-item lookups into a single findMany for the
      // distinct batch codes (one query regardless of item count).
      const codes = [...new Set(items.map((item: any) => item.asset))];
      const assets = await prisma.supportedAsset.findMany({
        where: { code: { in: codes } },
        select: { code: true },
      });
      const assetSet = new Set<string>(assets.map((a) => a.code));

      for (const item of items) {
        if (!assetSet.has(item.asset)) {
          return reply
            .code(422)
            .send(
              createErrorResponse(
                ErrorCodes.VALIDATION_ERROR,
                `Asset ${item.asset} is not supported`,
                { asset: item.asset },
              ),
            );
        }
      }

      // Validate each settlement item against merchant limits
      for (const item of items) {
        const amount = new Prisma.Decimal(item.amount);

        // Check minimum settlement amount
        if (settings?.minSettlementAmount) {
          const minAmount = new Prisma.Decimal(settings.minSettlementAmount);
          if (amount.lt(minAmount)) {
            return reply.code(422).send(
              createErrorResponse(
                ErrorCodes.VALIDATION_ERROR,
                `Settlement amount ${item.amount} is below minimum ${settings.minSettlementAmount}`,
                {
                  amount: item.amount,
                  minSettlementAmount: settings.minSettlementAmount,
                },
              ),
            );
          }
        }

        // Check maximum settlement amount
        if (settings?.maxSettlementAmount) {
          const maxAmount = new Prisma.Decimal(settings.maxSettlementAmount);
          if (amount.gt(maxAmount)) {
            return reply.code(422).send(
              createErrorResponse(
                ErrorCodes.VALIDATION_ERROR,
                `Settlement amount ${item.amount} exceeds maximum ${settings.maxSettlementAmount}`,
                {
                  amount: item.amount,
                  maxSettlementAmount: settings.maxSettlementAmount,
                },
              ),
            );
          }
        }
      }

      // Check daily settlement limit (aggregate all assets)
      if (settings?.dailySettlementLimit) {
        const startTimeMs = Date.now();

        // The daily window boundary is derived from the database's own clock
        // (date_trunc('day', now())) and the aggregate is filtered on the
        // authoritative "initiatedAt" column, rather than a JS Date computed
        // from the gateway's wall clock. A process restart or server clock
        // skew therefore cannot shift, bypass, or curtail the window (#472).
        const aggregateResult = await prisma.$queryRaw<
          [{ sum: string | null }]
        >`
        SELECT COALESCE(SUM(CAST("totalAmount" AS DECIMAL)), 0)::text as sum
        FROM "Settlement"
        WHERE "merchantId" = ${d.merchantId}
        AND "status"::text NOT IN ('failed', 'cancelled', 'superseded')
        AND "supersededById" IS NULL
        AND "initiatedAt" >= date_trunc('day', now())
      `;

        const currentDailyTotal = new Prisma.Decimal(
          aggregateResult?.[0]?.sum || "0",
        );
        const queryDurationMs = Date.now() - startTimeMs;
        request.log.debug(
          { queryDurationMs, merchantId: d.merchantId },
          "Daily settlement aggregate query",
        );

        const requestTotal = items.reduce(
          (sum: Prisma.Decimal, item: any) =>
            sum.plus(new Prisma.Decimal(item.amount)),
          new Prisma.Decimal(0),
        );
        const newDailyTotal = currentDailyTotal.plus(requestTotal);
        const dailyLimit = new Prisma.Decimal(settings.dailySettlementLimit);

        if (newDailyTotal.gt(dailyLimit)) {
          return reply.code(422).send(
            createErrorResponse(
              "QUOTA_EXCEEDED",
              `Daily settlement limit exceeded. Current: ${currentDailyTotal.toString()}, Requested: ${requestTotal.toString()}, Limit: ${settings.dailySettlementLimit}`,
              {
                currentDailyTotal: currentDailyTotal.toString(),
                requestedAmount: requestTotal.toString(),
                dailySettlementLimit: settings.dailySettlementLimit,
              },
            ),
          );
        }
      }

      try {
        const settlementResponse = await settlementClient.createSettlement(
          d,
          request.headers,
        );
        return reply
          .code(settlementResponse.status)
          .type(settlementResponse.contentType)
          .send(settlementResponse.body);
      } catch (err) {
        if (err instanceof SettlementEngineUnavailableError) {
          request.log.warn(
            { err },
            "settlement-engine unavailable during settlement creation",
          );
          return reply
            .code(504)
            .send(
              createErrorResponse(
                ErrorCodes.GATEWAY_TIMEOUT,
                "Settlement engine unavailable",
              ),
            );
        }
        throw err;
      }
    },
  );

  // Settlement-engine capability proxies (#1190): expose authenticated
  // merchant/admin access to bulk settlements, retry, batch status, and
  // reconciliation without requiring callers to reach settlement-engine
  // directly.
  const proxySettlementRequest = async (
    request: FastifyRequest,
    reply: FastifyReply,
    run: () => Promise<{ status: number; body: unknown; contentType: string }>,
  ) => {
    try {
      const result = await run();
      return reply
        .code(result.status)
        .type(result.contentType)
        .send(result.body);
    } catch (err) {
      if (err instanceof SettlementEngineUnavailableError) {
        request.log.warn({ err }, "settlement-engine unavailable");
        return reply
          .code(504)
          .send(
            createErrorResponse(
              ErrorCodes.GATEWAY_TIMEOUT,
              "Settlement engine unavailable",
            ),
          );
      }
      throw err;
    }
  };

  fastify.post(
    "/api/settlements/bulk",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) =>
      proxySettlementRequest(request, reply, () =>
        settlementClient.bulkSettlement(request.body, request.headers),
      ),
  );

  fastify.post<{ Params: { id: string } }>(
    "/api/settlements/:id/retry",
    {
      preValidation: [fastify.authenticate],
      preHandler: [logRequestBody],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) =>
      proxySettlementRequest(request, reply, () =>
        settlementClient.retrySettlement(request.params.id, request.headers),
      ),
  );

  fastify.get<{ Params: { batchId: string } }>(
    "/api/settlements/batch/:batchId/status",
    {
      preValidation: [fastify.authenticate],
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
    },
    async (request, reply) =>
      proxySettlementRequest(request, reply, () =>
        settlementClient.getBatchStatus(
          request.params.batchId,
          request.headers,
        ),
      ),
  );

  fastify.get(
    "/api/settlements/reconcile",
    {
      preValidation: [fastify.authenticate],
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (request, reply) =>
      proxySettlementRequest(request, reply, () =>
        settlementClient.reconcile(
          (request.query ?? {}) as Record<string, string | undefined>,
          request.headers,
        ),
      ),
  );

  fastify.get(
    "/api/admin/audit-log",
    {
      preValidation: [fastify.serviceAuth],
      config: { rateLimit: { max: 100, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { page, limit, entityType, action, startDate, endDate } =
        AuditLogQuery.parse(request.query ?? {});
      const where: Record<string, unknown> = {};

      if (entityType) {
        where.entityType = entityType;
      }
      if (action) {
        where.action = action;
      }
      if (startDate || endDate) {
        where.createdAt = {};
        if (startDate) {
          (where.createdAt as Record<string, Date>).gte = new Date(startDate);
        }
        if (endDate) {
          (where.createdAt as Record<string, Date>).lte = new Date(endDate);
        }
      }

      const [rows, total] = await Promise.all([
        prisma.auditLog.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take: limit,
          skip: (page - 1) * limit,
        }),
        prisma.auditLog.count({ where }),
      ]);

      return reply.send({
        data: rows,
        pagination: buildPaginationMeta(page, limit, total),
      });
    },
  );

  // Deployment metadata is fixed for the lifetime of the process (it comes
  // from env), so snapshot the representation once. This keeps the ETag stable
  // instead of changing on every request because of a fresh `updatedAt`.
  const deploymentsPayload = buildDeploymentsResponse({
    networkPassphrase: env.STELLAR_NETWORK_PASSPHRASE,
    settlementContractId: env.SETTLEMENT_CONTRACT_ID,
    governanceContractId: env.GOVERNANCE_CONTRACT_ID,
  });
  const deploymentsBody = JSON.stringify(deploymentsPayload);
  const deploymentsEtag = computeDeploymentsEtag(deploymentsBody);

  fastify.get(
    "/api/deployments",
    {
      schema: deploymentsRouteSchema,
    },
    async (request, reply) => {
      if (isEtagMatch(request.headers["if-none-match"], deploymentsEtag)) {
        return reply
          .code(304)
          .header("ETag", deploymentsEtag)
          .send();
      }

      return reply
        .header("ETag", deploymentsEtag)
        .type("application/json")
        .send(deploymentsBody);
    },
  );

  async function proxyDownstream(
    request: FastifyRequest,
    reply: FastifyReply,
    path: string,
    baseUrl: string,
    options: {
      headers?: Record<string, string>;
      body?: unknown;
      /** Maps a successful JSON response before it is relayed to the caller. */
      transform?: (payload: unknown) => unknown;
    } = {},
  ) {
    if (path.startsWith('//') || path.includes('://')) {
      return reply
        .code(400)
        .send(
          createErrorResponse(
            ErrorCodes.VALIDATION_ERROR,
            "Invalid upstream path",
          ),
        );
    }

    let targetUrl: string;
    try {
      targetUrl = new URL(path, baseUrl).toString();
      validateUpstreamUrl(targetUrl);
    } catch (err) {
      if (err instanceof SsrfRejectedError) {
        request.log.warn({ path, err: err.message }, "SSRF attempt rejected");
        return reply
          .code(403)
          .send(
            createErrorResponse(
              ErrorCodes.FORBIDDEN,
              "Request to internal host is not allowed",
            ),
          );
      }
      throw err;
    }

    const init: RequestInit = {
      method: request.method,
      headers: options.headers ?? {},
    };
    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body);
      (init.headers as Record<string, string>)["content-type"] =
        "application/json";
    }

    try {
      const response = await fetchUpstream(
        request,
        targetUrl,
        init,
        request.log,
        undefined,
        undefined,
        undefined,
        { trusted: true },
      );
      const body = await response.text();
      const contentType =
        response.headers.get("content-type") ?? "application/json";
      if (options.transform && response.ok) {
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          return reply.code(response.status).type(contentType).send(body);
        }
        return reply
          .code(response.status)
          .type(contentType)
          .send(options.transform(payload));
      }
      return reply.code(response.status).type(contentType).send(body);
    } catch (err) {
      if (err instanceof UpstreamTimeoutError) {
        return reply
          .code(504)
          .send(
            createErrorResponse(ErrorCodes.GATEWAY_TIMEOUT, "Gateway Timeout"),
          );
      }
      throw err;
    }
  }

  async function proxyFxUpstream(
    request: FastifyRequest,
    reply: FastifyReply,
    path: string,
  ) {
    return proxyDownstream(request, reply, path, env.FX_ENGINE_URL);
  }

  fastify.get("/api/rates", async (request, reply) => {
    reply.header("Cache-Control", "public, max-age=60");
    return proxyFxUpstream(request, reply, "/api/rates");
  });
  fastify.get("/api/currencies", async (request, reply) =>
    proxyFxUpstream(request, reply, "/api/currencies"),
  );

  // ============================================================================
  // SUPPORTED ASSETS (#319)
  // ============================================================================

  // GET /api/assets — list all supported assets
  fastify.get("/api/assets", async (request, reply) => {
    try {
      // #742 — Cache the asset list in Redis with a 5-minute TTL to avoid
      // re-querying a tiny reference table on every call. Falls back to the
      // database on cache miss or Redis failure.
      const cached = await redis.get("supported-assets").catch(() => null);
      if (cached) {
        try {
          return { data: JSON.parse(cached) };
        } catch (error) {
          request.log.warn(
            { error, key: "supported-assets" },
            "Evicting corrupt supported-assets Redis cache entry",
          );
          await redis.del("supported-assets").catch(() => {});
        }
      }

      const assets = await prisma.supportedAsset.findMany({
        where: { isActive: true },
        select: {
          code: true,
          contractId: true,
          decimals: true,
          name: true,
          isActive: true,
        },
      });

      await redis
        .set("supported-assets", JSON.stringify(assets), "EX", 300)
        .catch(() => {});

      return { data: assets };
    } catch (error) {
      request.log.error({ error }, "Failed to fetch supported assets");
      return reply
        .code(500)
        .send(
          createErrorResponse(
            ErrorCodes.INTERNAL_ERROR,
            "Internal server error",
          ),
        );
    }
  });

  // POST /api/admin/assets — admin endpoint to add new asset
  fastify.post(
    "/api/admin/assets",
    {
      preValidation: [fastify.serviceAuth],
    },
    async (request, reply) => {
      const body = CreateSupportedAssetBody.parse(request.body);

      try {
        const asset = await prisma.supportedAsset.create({
          data: body,
        });

        await logAuditEvent(
          "asset.created",
          "SupportedAsset",
          asset.code,
          { before: null, after: asset },
          request,
        );

        // Invalidate asset caches so the new asset is visible immediately.
        await redis.del("supported-assets").catch(() => {});

        return reply.code(201).send({ data: asset });
      } catch (error: any) {
        if (error.code === "P2002") {
          return reply
            .code(409)
            .send(
              createErrorResponse(
                ErrorCodes.INVALID_REQUEST,
                "Asset code already exists",
              ),
            );
        }
        request.log.error({ error }, "Failed to create supported asset");
        return reply
          .code(500)
          .send(
            createErrorResponse(
              ErrorCodes.INTERNAL_ERROR,
              "Internal server error",
            ),
          );
      }
    },
  );

  // PATCH /api/admin/assets/:code — admin endpoint to update asset
  fastify.patch(
    "/api/admin/assets/:code",
    {
      preValidation: [fastify.serviceAuth],
      schema: {
        params: {
          type: "object",
          required: ["code"],
          properties: {
            code: { type: "string", pattern: "^[A-Za-z0-9]{1,12}$" },
          },
        },
      },
    },
    async (request, reply) => {
      const { code: rawCode } = request.params as { code: string };
      const code = rawCode.toUpperCase();
      const body = UpdateSupportedAssetBody.parse(request.body);

      try {
        const before = await prisma.supportedAsset.findUnique({
          where: { code },
        });

        const asset = await prisma.supportedAsset.update({
          where: { code },
          data: body,
        });

        await logAuditEvent(
          "asset.updated",
          "SupportedAsset",
          asset.code,
          { before, after: asset },
          request,
        );

        // Invalidate asset caches so the update is visible immediately.
        await redis.del("supported-assets").catch(() => {});

        return { data: asset };
      } catch (error: any) {
        if (error.code === "P2025") {
          return reply
            .code(404)
            .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Asset not found"));
        }
        request.log.error({ error }, "Failed to update supported asset");
        return reply
          .code(500)
          .send(
            createErrorResponse(
              ErrorCodes.INTERNAL_ERROR,
              "Internal server error",
            ),
          );
      }
    },
  );

  // DELETE /api/admin/assets/:code — admin endpoint to delete asset
  fastify.delete(
    "/api/admin/assets/:code",
    {
      preValidation: [fastify.serviceAuth],
      schema: {
        params: {
          type: "object",
          required: ["code"],
          properties: {
            code: { type: "string", pattern: "^[A-Za-z0-9]{1,12}$" },
          },
        },
      },
    },
    async (request, reply) => {
      const { code: rawCode } = request.params as { code: string };
      const code = rawCode.toUpperCase();

      try {
        const before = await prisma.supportedAsset.delete({
          where: { code },
        });

        await logAuditEvent(
          "asset.deleted",
          "SupportedAsset",
          code,
          { before, after: null },
          request,
        );

        // Invalidate asset caches so the deletion is visible immediately.
        await redis.del("supported-assets").catch(() => {});

        return reply.code(204).send();
      } catch (error: any) {
        if (error.code === "P2025") {
          return reply
            .code(404)
            .send(createErrorResponse(ErrorCodes.NOT_FOUND, "Asset not found"));
        }
        request.log.error({ error }, "Failed to delete supported asset");
        return reply
          .code(500)
          .send(
            createErrorResponse(
              ErrorCodes.INTERNAL_ERROR,
              "Internal server error",
            ),
          );
      }
    },
  );

  fastify.get(
    "/api/quote",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: { type: "string" },
          properties: {
            from: { type: "string" },
            to: { type: "string" },
            amount: { type: "string" },
            slippageBps: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      const query = new URLSearchParams(
        request.query as Record<string, string>,
      ).toString();
      const path = query ? `/api/quote?${query}` : "/api/quote";
      return proxyFxUpstream(request, reply, path);
    },
  );

  // ============================================================================
  // DOWNSTREAM PROXY ROUTES (#1192)
  // ============================================================================

  // Authenticated gateway access to the fx-engine and indexer flows that were
  // previously only reachable by calling those services directly.

  // GET /api/rates/history — historical FX rate lookup
  fastify.get(
    "/api/rates/history",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const query = new URLSearchParams(
        request.query as Record<string, string>,
      ).toString();
      const path = query ? `/api/rates/history?${query}` : "/api/rates/history";
      return proxyDownstream(request, reply, path, env.FX_ENGINE_URL);
    },
  );

  // POST /api/quote/verify — verify a cached FX quote before using it
  fastify.post(
    "/api/quote/verify",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) =>
      proxyDownstream(request, reply, "/api/quote/verify", env.FX_ENGINE_URL, {
        body: request.body,
      }),
  );

  const indexerAuthHeaders: Record<string, string> = env.INTER_SERVICE_SECRET
    ? { "x-service-token": env.INTER_SERVICE_SECRET }
    : {};

  // GET /api/events — list indexed on-chain events
  fastify.get(
    "/api/events",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const query = new URLSearchParams(
        request.query as Record<string, string>,
      ).toString();
      const path = query ? `/api/events?${query}` : "/api/events";
      return proxyDownstream(request, reply, path, env.INDEXER_URL, {
        headers: indexerAuthHeaders,
      });
    },
  );

  // GET /api/webhooks — list the caller's webhook subscriptions
  fastify.get(
    "/api/webhooks",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const payload = request.user as MerchantJwtPayload;
      return proxyDownstream(request, reply, "/api/webhooks", env.INDEXER_URL, {
        headers: indexerAuthHeaders,
        // The indexer lists every subscription; expose only the caller's own.
        transform: (body) =>
          Array.isArray(body)
            ? body.filter(
                (sub: { merchantId?: string | null }) =>
                  sub?.merchantId === payload.merchantId,
              )
            : body,
      });
    },
  );

  // POST /api/webhooks — register a webhook subscription for the caller
  fastify.post(
    "/api/webhooks",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const payload = request.user as MerchantJwtPayload;
      const body = (request.body ?? {}) as Record<string, unknown>;
      return proxyDownstream(request, reply, "/api/webhooks", env.INDEXER_URL, {
        headers: indexerAuthHeaders,
        // A subscription always belongs to the authenticated merchant.
        body: { ...body, merchantId: payload.merchantId },
      });
    },
  );

  // DELETE /api/webhooks/:id — unsubscribe a webhook
  fastify.delete<{ Params: { id: string } }>(
    "/api/webhooks/:id",
    {
      preValidation: [fastify.authenticate],
    },
    async (request, reply) => {
      const payload = request.user as MerchantJwtPayload;
      const { id } = request.params;
      if (!WEBHOOK_SUBSCRIPTION_ID_PATTERN.test(id)) {
        return reply
          .code(400)
          .send(
            createErrorResponse(
              ErrorCodes.VALIDATION_ERROR,
              "Invalid webhook id: must be a UUID or a legacy wh_<id>",
            ),
          );
      }
      return proxyDownstream(
        request,
        reply,
        `/api/webhooks/${encodeURIComponent(id)}`,
        env.INDEXER_URL,
        {
          // The indexer enforces ownership from the caller's merchant identity.
          headers: {
            ...indexerAuthHeaders,
            "x-merchant-id": payload.merchantId ?? "",
          },
        },
      );
    },
  );

  return fastify;
}

// ─── Warmup ─────────────────────────────────────────────────────────────────

export interface DownstreamService {
  name: string;
  healthUrl: string;
  capabilityUrl: string;
  serviceToken?: string;
}

export function getDownstreamServices(env: Env): DownstreamService[] {
  return [
    {
      name: "fx-engine",
      healthUrl: `${env.FX_ENGINE_URL}/api/health`,
      capabilityUrl: `${env.FX_ENGINE_URL}/api/currencies`,
    },
    {
      name: "indexer",
      healthUrl: `${env.INDEXER_URL}/api/health`,
      capabilityUrl: `${env.INDEXER_URL}/api/events?limit=1`,
      serviceToken: env.INTER_SERVICE_SECRET,
    },
    {
      name: "settlement-engine",
      healthUrl: `${env.SETTLEMENT_ENGINE_URL}/api/health`,
      capabilityUrl: `${env.SETTLEMENT_ENGINE_URL}/api/settlements?limit=1`,
      serviceToken: env.INTER_SERVICE_SECRET,
    },
  ];
}

/**
 * Make best-effort warmup requests to downstream services so their caches,
 * connection pools, and health state are ready before the gateway accepts
 * traffic. Each probe carries a unique x-trace-id so operators can correlate
 * startup events across services, and runs both the liveness ping and a
 * work-bearing capability endpoint so schema/DB drift is visible at startup.
 *
 * Errors are logged but never thrown — a downstream that is still warming up
 * should not prevent the gateway from starting.
 */
export async function warmupDownstreamServices(
  env: Env,
  logger: FastifyBaseLogger,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const services = getDownstreamServices(env);

  await checkDownstreamReadiness(services, {
    fetchImpl,
    logger: {
      info: (obj, msg) => logger.info(obj as object, msg),
      warn: (obj, msg) => logger.warn(obj as object, msg),
    },
  });
}

// Graceful shutdown
let mainApp: ReturnType<typeof Fastify> | null = null;
let metricsServer: ReturnType<typeof startMetricsServer> | null = null;
let mainWebhookQueue: ReturnType<typeof createWebhookQueue> | null = null;
let redisMemoryMonitor: ReturnType<typeof startRedisMemoryMonitor> | null = null;
let mainWebhookWorker: ReturnType<typeof createWebhookWorker> | null = null;
let shuttingDown = false;

export function setSharedPgPool(pool: pg.Pool | null): void {
  sharedPgPool = pool;
}

export function getSharedPgPool(): pg.Pool | null {
  return sharedPgPool;
}

export function setSharedRedis(client: ReturnType<typeof createRedisClient> | null): void {
  sharedRedis = client;
}

export function getSharedRedis(): ReturnType<typeof createRedisClient> | null {
  return sharedRedis;
}

export function setMainApp(app: ReturnType<typeof Fastify> | null): void {
  mainApp = app;
}

export function getMainApp(): ReturnType<typeof Fastify> | null {
  return mainApp;
}

export function resetShutdownStateForTests(): void {
  shuttingDown = false;
}

export async function shutdown(signal: string, exitProcess: boolean = true) {
  if (shuttingDown) return;
  shuttingDown = true;

  const app = mainApp;
  app?.log.info(`Received ${signal}, shutting down gracefully...`);

  try {
    // Stop crons first so no new jobs are enqueued
    stopAbandonedPaymentsCron();
    stopIdempotencyKeyCleanupCron();

    // Stop the Redis memory monitor (#1205) so no timer outlives shutdown
    if (redisMemoryMonitor) {
      redisMemoryMonitor.stop();
      redisMemoryMonitor = null;
    }

    // Drain the webhook worker, then close the queue, before Prisma disconnect
    if (mainWebhookWorker) {
      await mainWebhookWorker.close().catch((err: unknown) => {
        app?.log.warn({ err }, "Webhook worker close failed during shutdown (non-fatal)");
      });
      mainWebhookWorker = null;
    }

    // Close the webhook queue after crons stop, before Prisma disconnect
    if (mainWebhookQueue) {
      await mainWebhookQueue.close().catch((err: unknown) => {
        app?.log.warn({ err }, "Webhook queue close failed during shutdown (non-fatal)");
      });
      mainWebhookQueue = null;
    }

    if (app) {
      await app.close().catch(() => {});
    }
    if (metricsServer) {
      await new Promise<void>((resolve) =>
        metricsServer!.close(() => resolve()),
      );
    }
    if (defaultPrisma) {
      await defaultPrisma.$disconnect().catch(() => {});
    }

    // Cleanly close pg.Pool
    if (sharedPgPool) {
      await sharedPgPool.end().catch((err: unknown) => {
        app?.log.warn({ err }, "pg.Pool end failed during shutdown (non-fatal)");
      });
      sharedPgPool = null;
    }

    // Cleanly close sharedRedis
    if (sharedRedis) {
      try {
        if (typeof (sharedRedis as any).quit === "function") {
          await (sharedRedis as any).quit();
        } else if (typeof (sharedRedis as any).disconnect === "function") {
          (sharedRedis as any).disconnect();
        }
      } catch {
        if (typeof (sharedRedis as any).disconnect === "function") {
          (sharedRedis as any).disconnect();
        }
      }
      sharedRedis = null;
    }

    // Cleanly clear shared Redis clients
    await clearSharedRedisClients().catch((err: unknown) => {
      app?.log.warn({ err }, "clearSharedRedisClients failed during shutdown (non-fatal)");
    });

    if (exitProcess) {
      process.exit(0);
    }
  } catch (err) {
    app?.log.error(err, "Error during shutdown");
    if (exitProcess) {
      process.exit(1);
    } else {
      throw err;
    }
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

const start = async () => {
  try {
    const app = mainApp!;
    const prisma = getDefaultPrisma();
    const redis = sharedRedis!;

    await runStartupChecks({
      service: "api-gateway",
      version: SERVICE_VERSION,
      logger: app.log,
      checks: [
        {
          name: "prisma",
          fn: () => connectWithRetry(prisma, app.log),
          critical: true,
        },
        {
          name: "redis",
          fn: () => waitForRedis(redis, app.log),
          critical: true,
        },
      ],
    });

    // #314 — warmup downstream services with unique trace IDs
    await warmupDownstreamServices(env, app.log);

    // #387 — Redis memory monitoring
    redisMemoryMonitor = startRedisMemoryMonitor(redis, app.log);

    if (process.env.NODE_ENV !== "test") {
      const webhookQueue = createWebhookQueue("gateway-expired-webhooks", {
        url: env.REDIS_URL,
      });
      mainWebhookQueue = webhookQueue;
      const webhookWorker = createWebhookWorker(
        "gateway-expired-webhooks",
        {
          url: env.REDIS_URL,
          maxRetriesPerRequest: null,
        },
        {
          logger: {
            info: (obj: Record<string, unknown>, msg: string) =>
              app.log.info(obj, msg),
            warn: (obj: Record<string, unknown>, msg: string) =>
              app.log.warn(obj, msg),
            error: (obj: Record<string, unknown>, msg: string) =>
              app.log.error(obj, msg),
          },
        },
      );
      mainWebhookWorker = webhookWorker;
      startAbandonedPaymentsCron(
        prisma,
        app.log,
        env.PAYMENT_ABANDONMENT_HOURS,
        webhookQueue,
        redis,
      );
      startIdempotencyKeyCleanupCron(prisma, app.log, { redis });
    }
    await app.listen({ port: PORT, host: "0.0.0.0" });
  } catch (err) {
    mainApp?.log.error({ err }, "Gateway startup warning");
    process.exit(1);
  }
};

const isDirectRun = Boolean(
  process.argv[1] &&
  (process.argv[1].endsWith("index.ts") ||
    process.argv[1].endsWith("index.js")),
);
if (isDirectRun) {
  mainApp = await buildApp();
  installCrashHandlers(mainApp.log);

  // Served on its own port (see startMetricsServer), not the application
  // port — keeps the scrape endpoint unauthenticated without exposing it
  // alongside application traffic. Started only for the real server process,
  // not when buildApp() is called directly by tests.
  promClient.collectDefaultMetrics();
  metricsServer = startMetricsServer({
    appPort: PORT,
    metricsPort: env.METRICS_PORT,
    contentType: promClient.register.contentType,
    getMetrics: () => promClient.register.metrics(),
    log: mainApp.log,
    scrapeToken: env.METRICS_SCRAPE_TOKEN,
  });

  logFeatureFlags(mainApp.log);
  start();
}
