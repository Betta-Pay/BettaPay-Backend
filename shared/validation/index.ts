import { z } from 'zod';
import { IncomingMessage } from 'http';
import { randomUUID } from 'crypto';
import { FastifyRequest } from 'fastify';
import { resolveAllowedOrigins } from './cors.js';
import { createValidationContext } from './envAwareSchema.js';
import {
  validateStellarContractId,
  validateStellarPublicKey,
  validateStellarSecretKey,
} from '@bettapay/stellar-utils';

export * from './schemas.js';
export * from './currency.js';
export * from './plugins.js';
export * from './prisma.js';
export * from './cors.js';
export * from './tracing.js';
export * from './fastify-plugins.js';
export * from './logger.js';
export * from './envAwareSchema.js';
export * from './webhookSchema.js';
export * from './health.js';
export * from './audit.js';
export * from './redis.js';
export * from './metrics-server.js';
export * from './feature-flags.js';
export * from './startup-checks.js';
export * from './encryption.js';
export * from './route-audit.js';
// Expose the merchant cache through the package entry point so services can
// import it via "@bettapay/validation" instead of relative paths that break
// in the built output.
export * from './merchant-cache.js';
// FeeScheduleItem (schema + type) is re-exported via `./schemas.js` above so
// settlement/FX consumers import it from the package barrel only (#820).
import "dotenv/config";

export function genReqId(req: FastifyRequest | IncomingMessage): string {
  const reqId = req.headers["x-request-id"];
  return (Array.isArray(reqId) ? reqId[0] : reqId) || randomUUID();
}

// ─── Standard error response envelope ─────────────────────────────────────────
// Every API error response follows { error: { code, message, details? } } so
// clients can branch on a stable `code` instead of parsing human-readable strings.

export const ErrorCodes = {
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  INVALID_REQUEST: "INVALID_REQUEST",
  RATE_LIMITED: "RATE_LIMITED",
  REQUEST_TIMEOUT: "REQUEST_TIMEOUT",
  GATEWAY_TIMEOUT: "GATEWAY_TIMEOUT",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  UNSUPPORTED_CURRENCY_PAIR: "UNSUPPORTED_CURRENCY_PAIR",
  INVALID_AMOUNT: "INVALID_AMOUNT",
  INVALID_QUERY: "INVALID_QUERY",
  // #911 — a request body exceeded the route's configured limit. Returned as
  // a typed 413 so clients can distinguish it from a malformed JSON 400.
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  INVALID_ORIGIN: "INVALID_ORIGIN",
  CONCURRENCY_EXCEEDED: "CONCURRENCY_EXCEEDED",
  // #317 — returned when a suspended merchant attempts to create a payment
  // or settlement. Distinct from INVALID_REQUEST so clients can branch on it.
  MERCHANT_SUSPENDED: "MERCHANT_SUSPENDED",
  // Returned when a state-transition request is a no-op because the entity is
  // already in the requested state (e.g. suspending a suspended merchant).
  // Distinct from INVALID_REQUEST so operators can tell a retry-safe no-op
  // apart from a genuinely malformed request.
  MERCHANT_STATE_CONFLICT: "MERCHANT_STATE_CONFLICT",
  QUOTE_TOO_YOUNG: "QUOTE_TOO_YOUNG",
  QUOTE_TOO_OLD: "QUOTE_TOO_OLD",
  WALLET_AUTH_LOCKOUT: "WALLET_AUTH_LOCKOUT",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export interface ErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
    reqId?: string;
  };
}

export function createErrorResponse(
  code: string,
  message: string,
  details?: unknown,
  reqId?: string,
): ErrorResponse {
  const error: ErrorResponse["error"] = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  if (reqId !== undefined) {
    error.reqId = reqId;
  }
  return { error };
}

// Backend environment schema — all critical values are required.
// Services will refuse to start if any required variable is missing.
export const EnvSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "production", "test"])
      .default("development"),
    PORT: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("3000"),

    // Metrics server port (#835) — when set, overrides the default derived port
    // (appPort + 1000). Validated as an integer in the valid TCP port range [0, 65535].
    // Port 0 is allowed for ephemeral port assignment in tests and dynamic deployments.
    METRICS_PORT: z
      .string()
      .optional()
      .transform((s) => {
        if (!s || s.trim() === "") return undefined;
        return Number(s);
      })
      .refine(
        (val) => val === undefined || (Number.isInteger(val) && val >= 0 && val <= 65535),
        {
          message: "METRICS_PORT must be an integer between 0 and 65535",
        },
      ),

    // Feature flags — comma-separated list of enabled flag names, e.g.
    // "new_settlement_flow,enhanced_fx_quotes". An absent or empty value means
    // all flags are disabled. Flag names are matched case-insensitively.
    FEATURE_FLAGS: z.string().optional(),

    // Two-tier upstream timeouts.
    // READ_TIMEOUT_MS caps idempotent GET calls (fx quotes, indexer events) so
    // the gateway fails fast during upstream read outages. Default: 2 s.
    // WRITE_TIMEOUT_MS caps mutation calls (POST settlements) where the
    // downstream service may need longer to commit. Default: 30 s.
    READ_TIMEOUT_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("2000"),
    WRITE_TIMEOUT_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("30000"),

    // Logging — pino level for the shared logger config (#119).
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),

    // Fraction of inbound requests that should be marked for trace sampling.
    // Route config can override this value for targeted debugging.
    TRACE_SAMPLE_RATE: z
      .string()
      .default("1")
      .transform((value) => Number(value))
      .pipe(z.number().finite().min(0).max(1)),

    // Fees — default basis points applied when a merchant has no custom fee rule.
    FEES_DEFAULT_BPS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("100"),

    // Volume-based fee discount tiers — optional JSON array of tier objects.
    // Each tier defines a minimum monthly gross volume threshold (in USD/USDC)
    // and a discount in basis points subtracted from the merchant's base feeBps.
    // Tiers are evaluated in descending volumeUsd order; the highest-matching
    // tier wins. The effective fee is clamped to [0, feeBps] (never negative).
    //
    // Example:
    //   FEE_DISCOUNT_TIERS='[{"volumeUsd":10000,"discountBps":10},{"volumeUsd":50000,"discountBps":25}]'
    //
    // A merchant with $15 000 monthly volume and a 100 bps base fee would pay
    // 90 bps effective fee (100 − 10 = 90).
    FEE_DISCOUNT_TIERS: z
      .string()
      .optional()
      .transform((s): Array<{ volumeUsd: number; discountBps: number }> => {
        if (!s) return [];
        try {
          const parsed = JSON.parse(s);
          if (!Array.isArray(parsed)) return [];
          return parsed.filter(
            (t): t is { volumeUsd: number; discountBps: number } =>
              typeof t === "object" &&
              t !== null &&
              typeof t.volumeUsd === "number" &&
              typeof t.discountBps === "number" &&
              t.volumeUsd >= 0 &&
              t.discountBps >= 0,
          );
        } catch {
          return [];
        }
      })
      .pipe(
        z.array(
          z.object({
            volumeUsd: z.number().nonnegative(),
            discountBps: z.number().nonnegative(),
          }),
        ),
      ),

    // Auth
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
    JWT_EXPIRES_IN: z.string().default("24h"),
    FIELD_ENCRYPTION_KEY: z
      .string()
      .min(32, "FIELD_ENCRYPTION_KEY must be at least 32 characters"),
    // Admin API key for privileged endpoints (optional)
    ADMIN_API_KEY: z
      .string()
      .min(32, "ADMIN_API_KEY must be at least 32 characters")
      .optional(),
    // Required only for api-gateway (Google OAuth login) — see the
    // per-service check in validateEnv (#1254). Other services never read
    // this, so it must not be forced on them.
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),

    // Google OAuth — optional comma-separated list of allowed email domains.
    // When set, only emails from these domains can authenticate.
    ALLOWED_EMAIL_DOMAINS: z.string().optional(),

    // Google OAuth lockout configuration.
    AUTH_MAX_FAILED_ATTEMPTS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("5"),
    AUTH_LOCKOUT_MINUTES: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("15"),

    // Indexer RPC backoff ceiling. Doubles the wait interval on 429s up to
    // this maximum value.
    MAX_BACKOFF_INTERVAL_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("300000"),

    // Inter-service auth — shared secret presented in the `x-service-token` header
    // on internal (service-to-service) calls. Required so services fail fast
    // rather than silently trusting an unauthenticated network.
    INTER_SERVICE_SECRET: z
      .string()
      .min(16, "INTER_SERVICE_SECRET must be at least 16 characters"),

    // Prometheus metrics — optional scrape auth Bearer token (#836)
    // When set, must be at least 16 characters. Scrape auth is optional in development.
    METRICS_SCRAPE_TOKEN: z
      .string()
      .min(16, "METRICS_SCRAPE_TOKEN must be at least 16 characters")
      .optional(),

    // CORS — comma-separated origins (parsed to string[] in validateEnv)
    ALLOWED_ORIGINS: z.string().optional(),

    // Database — required; services crash fast if not provided
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

    // Read-replica database — optional; if provided, Prisma routes read queries
    // (findMany, findFirst, count, aggregate) to this URL while writes go to DATABASE_URL.
    // When absent a warning is logged and all queries use the primary database.
    DATABASE_READ_REPLICA_URL: z.string().optional(),

    // Connection pool — limits concurrent DB connections and prevents
    // connection exhaustion under burst traffic. Pool timeout ensures
    // a stalled query does not block the entire service indefinitely.
    // Values are applied as ?connection_limit=N&pool_timeout=10 on the
    // connection URL; pg.Pool.max is set to the same size for adapter-
    // based clients (api-gateway). Default of 10 matches pg.Pool's own
    // built-in default and is safe for most workloads.
    DATABASE_POOL_SIZE: z
      .string()
      .transform((s) => parseInt(s, 10))
      .pipe(z.number().int().min(1).max(10000))
      .default("10"),
    DATABASE_POOL_TIMEOUT: z
      .string()
      .transform((s) => parseInt(s, 10))
      .pipe(z.number().int().min(1).max(3600))
      .default("10"),

    // Redis — optional, falls back to localhost
    REDIS_URL: z.string().default("redis://localhost:6379"),
    REDIS_MAX_RETRIES: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("3"),

    // BullMQ degraded health threshold — waiting jobs strictly above this count
    // flip service health to degraded (#896).
    BULLMQ_WAITING_DEGRADED_THRESHOLD: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("1000")
      .refine((val) => Number.isFinite(val) && val > 0, {
        message: "BULLMQ_WAITING_DEGRADED_THRESHOLD must be a positive integer",
      }),

    // Per-merchant concurrent request limiting
    MERCHANT_MAX_CONCURRENCY: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("10"),

    // Stellar
    STELLAR_RPC_URL: z
      .string()
      .url()
      .default("https://soroban-testnet.stellar.org"),
    STELLAR_NETWORK_PASSPHRASE: z
      .string()
      .default("Test SDF Network ; September 2015"),
    STELLAR_HORIZON_URL: z
      .string()
      .url()
      .default("https://horizon-testnet.stellar.org"),

    // Contract addresses — required; no silent fallbacks in code
    SETTLEMENT_CONTRACT_ID: z
      .string()
      .min(1, "SETTLEMENT_CONTRACT_ID is required"),
    GOVERNANCE_CONTRACT_ID: z
      .string()
      .min(1, "GOVERNANCE_CONTRACT_ID is required"),
    ADMIN_ADDRESS: z.string().min(1, "ADMIN_ADDRESS is required"),
    ADMIN_SECRET: z.string().min(1, "ADMIN_SECRET is required"),

    // Multi-contract indexing — comma-separated contract IDs; falls back to
    // SETTLEMENT_CONTRACT_ID for backward compatibility.
    CONTRACT_IDS: z.string().optional(),
    CONTRACT_NAMES: z.string().optional(),

    // Service URLs (used by gateway to proxy requests)
    API_GATEWAY_URL: z.string().url().default("http://localhost:3000"),
    FX_ENGINE_URL: z.string().url().default("http://localhost:3002"),
    SETTLEMENT_ENGINE_URL: z.string().url().default("http://localhost:3001"),
    INDEXER_URL: z.string().url().default("http://localhost:3003"),

    // Number of trusted reverse-proxy hops in front of the gateway (#621).
    // X-Forwarded-For / X-Real-IP are only consulted when this is > 0 — the
    // header is otherwise attacker-controlled and unconditionally trusting it
    // (the prior behavior) let a spoofed X-Forwarded-For poison AuditLog.ipAddress.
    // Default 0 means: never trust the header, always use the raw socket address.
    TRUSTED_PROXY_COUNT: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("0"),

    // FX Engine — live rate fetching and caching
    RATES_API_URL: z
      .string()
      .url()
      .default(
        "https://api.coingecko.com/api/v3/simple/price?ids=usd-coin,tether-eurt,stellar&vs_currencies=ngn",
      ),
    BACKUP_RATES_API_URL: z
      .string()
      .url()
      .optional(),
    BACKUP_RATES_API_KEY: z
      .string()
      .optional(),
    RATES_REFRESH_INTERVAL_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("60000"),
    RATES_CACHE_TTL_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("60000"),

    // FX Engine — circuit breaker cooldown before probing CoinGecko again
    // after 5 consecutive failures. Default: 5 minutes.
    CIRCUIT_BREAKER_COOLDOWN_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("300000"),

    // FX Engine — maximum allowed deviation (in basis points) between the
    // current cached rate and a newly fetched rate. When the deviation
    // exceeds this threshold the new rate is rejected, the old rate is
    // preserved, and a warning is logged. Default: 2000 bps = 20%.
    MAX_DEVIATION_BPS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("2000"),

    // FX Engine — staleness threshold (seconds)
    MAX_STALE_SECONDS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("300")
      .refine((val) => Number.isFinite(val) && val > 0, {
        message: "MAX_STALE_SECONDS must be a positive integer",
      }),

    // FX Engine — slippage tolerance (basis points; 100 bps = 1%)
    DEFAULT_SLIPPAGE_BPS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("50"),
    MAX_SLIPPAGE_BPS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("500"),

    // FX Engine — maximum accepted body size for the quote verification
    // route. Configurable so operators can tighten the limit without a code
    // change; the route applies it with Fastify's per-route bodyLimit.
    FX_QUOTE_BODY_LIMIT_BYTES: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("1048576")
      .refine((val) => Number.isFinite(val) && val > 0, {
        message: "FX_QUOTE_BODY_LIMIT_BYTES must be a positive integer",
      }),

    // FX Engine — quote age validation
    QUOTE_MIN_AGE_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("1000")
      .refine((val) => Number.isFinite(val) && val > 0, {
        message: "QUOTE_MIN_AGE_MS must be a positive integer",
      }),
    QUOTE_MAX_LIFETIME_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("300000")
      .refine((val) => Number.isFinite(val) && val > 0, {
        message: "QUOTE_MAX_LIFETIME_MS must be a positive integer",
      }),

    // Indexer — lag warning threshold (number of ledgers behind the Stellar tip)
    INDEXER_LAG_WARN_THRESHOLD: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("10"),

    // Indexer — smart startup ledger discovery (#352)
    // When no indexed events exist, start from max(1, tip - INITIAL_BACKFILL_LEDGERS).
    INITIAL_BACKFILL_LEDGERS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("1000"),
    // Manual override: skip auto-discovery and start from this ledger.
    INDEX_FROM_LEDGER: z.string().optional(),

    // Indexer — Poll cycle timeout (ms). When a cycle exceeds this, it is aborted.
    POLL_TIMEOUT_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("30000"),

    // Indexer — Event retention policy
    EVENT_RETENTION_DAYS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("30")
      .refine((val) => {
        // Use createValidationContext so env-aware branching is centralised
        // rather than duplicated inline with raw process.env access.
        const { isProduction } = createValidationContext();
        return !isProduction || val >= 1;
      }, {
        message: "EVENT_RETENTION_DAYS must be >= 1 in production",
      }),

    // FX Engine — Rate history retention (days).
    // Snapshots older than this are purged by the daily rate-history-cleanup job.
    RATE_HISTORY_RETENTION_DAYS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("7")
      .refine((val) => val >= 1, {
        message: "RATE_HISTORY_RETENTION_DAYS must be >= 1",
      }),

    // Settlement Batching — interval (seconds) for batch job and minimum count per batch.
    // Reject zero/negative intervals (tight loop risk) and unreasonable upper bounds.
    BATCH_INTERVAL_SECONDS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("300")
      .refine((val) => Number.isFinite(val) && val >= 1 && val <= 86400, {
        message: "BATCH_INTERVAL_SECONDS must be between 1 and 86400",
      }),
    BATCH_MIN_COUNT: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("2")
      .refine((val) => Number.isFinite(val) && val >= 1 && val <= 10000, {
        message: "BATCH_MIN_COUNT must be between 1 and 10000",
      }),
    // Gross volume that batches an asset even when below BATCH_MIN_COUNT (0 disables).
    BATCH_VOLUME_THRESHOLD: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("0")
      .refine((val) => Number.isFinite(val) && Number.isInteger(val) && val >= 0, {
        message: "BATCH_VOLUME_THRESHOLD must be >= 0",
      }),
    // Max settlements processed per batching run (0 = unlimited). Remaining
    // pending settlements are picked up, oldest first, by the next run.
    BATCH_MAX_SIZE: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("0")
      .refine((val) => Number.isFinite(val) && val >= 0, {
        message: "BATCH_MAX_SIZE must be >= 0",
      }),

    // Settlement Engine — optional daily volume limit for pre-validation.
    // When set, the settlement engine rejects settlement creation requests
    // that would exceed this limit within a single day (UTC). Default: 100000.
    DAILY_SETTLEMENT_VOLUME_LIMIT: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("100000"),

    // Settlement Engine — worker job timeout (ms)
    SETTLEMENT_JOB_TIMEOUT_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("30000")
      .refine((val) => Number.isFinite(val) && val > 0, {
        message: "SETTLEMENT_JOB_TIMEOUT_MS must be a positive integer",
      }),

    // Abandoned-payments cron — a payment with no activity past this many
    // minutes is considered abandoned. Also the correlation mechanism for
    // the webhook reliability metric. Default matches the gateway health
    // check's current inline fallback (api-gateway/src/health.ts).
    ABANDONMENT_THRESHOLD_MINUTES: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("1440"),
    // Payment abandonment timeout (hours) — payments in 'initiated' state older
    // than this are transitioned to 'cancelled' by the abandoned-payments cron.
    // Sane bounds: 1 hour minimum to 168 hours (7 days) maximum. Default: 24 hours.
    PAYMENT_ABANDONMENT_HOURS: z.coerce
      .number()
      .int()
      .min(1, "PAYMENT_ABANDONMENT_HOURS must be at least 1")
      .max(168, "PAYMENT_ABANDONMENT_HOURS cannot exceed 168 (7 days)")
      .default(24),
    // How often the abandoned-payments cron runs (ms). Default matches the
    // cron's current inline `setInterval` value (api-gateway/src/abandoned-payments-cron.ts).
    ABANDONED_PAYMENTS_CRON_INTERVAL_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("3600000"),
    // How often the idempotency-key cleanup cron runs (ms). Default matches
    // the cron's current inline fallback (api-gateway/src/idempotency-key-cleanup-cron.ts).
    IDEMPOTENCY_KEY_CLEANUP_CRON_INTERVAL_MS: z
      .string()
      .transform((s) => parseInt(s, 10))
      .default("3600000"),

    // Rate-limit kill-switch. Validated here so a typo like "False" (capital
    // F) fails fast at boot instead of silently being treated as enabled —
    // the gateway's own disable check (api-gateway/src/index.ts) only matches
    // exactly 'false' or '0' and is left untouched.
    RATE_LIMIT_ENABLED: z.enum(["true", "false", "1", "0"]).default("true"),

    // Webhook test URL allowlist for SSRF prevention (#900).
    WEBHOOK_TEST_ALLOWED_HOSTS: z.string().default("example.com,*.example.com,webhook.site"),
  })
  .superRefine((data, ctx) => {
    if (data.QUOTE_MIN_AGE_MS >= data.QUOTE_MAX_LIFETIME_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "QUOTE_MIN_AGE_MS must be less than QUOTE_MAX_LIFETIME_MS",
        path: ["QUOTE_MIN_AGE_MS"],
      });
    }

    if (data.NODE_ENV === "production") {
      // #1252 — Reject placeholder or malformed Stellar strkeys in production.
      // Contract IDs must be C... contract strkeys, ADMIN_ADDRESS a G...
      // account strkey, and ADMIN_SECRET an S... secret strkey; each is a
      // fixed prefix followed by 55 base32 chars (A-Z, 2-7).
      const strkeyChecks: Array<{
        field:
          | "SETTLEMENT_CONTRACT_ID"
          | "GOVERNANCE_CONTRACT_ID"
          | "ADMIN_ADDRESS"
          | "ADMIN_SECRET";
        re: RegExp;
        prefix: string;
      }> = [
        { field: "SETTLEMENT_CONTRACT_ID", re: /^C[A-Z2-7]{55}$/, prefix: "C" },
        { field: "GOVERNANCE_CONTRACT_ID", re: /^C[A-Z2-7]{55}$/, prefix: "C" },
        { field: "ADMIN_ADDRESS", re: /^G[A-Z2-7]{55}$/, prefix: "G" },
        { field: "ADMIN_SECRET", re: /^S[A-Z2-7]{55}$/, prefix: "S" },
      ];
      for (const { field, re, prefix } of strkeyChecks) {
        if (!re.test(data[field])) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${field} must be a valid Stellar strkey starting with '${prefix}'`,
            path: [field],
          });
        }
      }

      const secret = data.JWT_SECRET;
      if (!secret) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "JWT_SECRET is required in production",
          path: ["JWT_SECRET"],
        });
        return;
      }

      const defaults = [
        "change-me-to-a-long-random-secret-before-production",
        "super-secret-development-key-please-change",
      ];
      if (defaults.includes(secret)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "JWT_SECRET cannot be a default development value in production",
          path: ["JWT_SECRET"],
        });
        return;
      }

      const lowerSecret = secret.toLowerCase();
      if (
        lowerSecret.includes("please-change") ||
        lowerSecret.includes("change-me") ||
        lowerSecret.includes("development")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "JWT_SECRET cannot contain development placeholders (e.g., 'change-me', 'please-change', 'development')",
          path: ["JWT_SECRET"],
        });
        return;
      }

      const uniqueChars = new Set(secret).size;
      if (uniqueChars < 8) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "JWT_SECRET is too weak: must contain at least 8 unique characters",
          path: ["JWT_SECRET"],
        });
        return;
      }

      const hasLower = /[a-z]/.test(secret);
      const hasUpper = /[A-Z]/.test(secret);
      const hasDigit = /[0-9]/.test(secret);
      const hasSpecial = /[^a-zA-Z0-9]/.test(secret);

      if (!hasLower || !hasUpper || (!hasDigit && !hasSpecial)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "JWT_SECRET is too weak: must include a mix of uppercase letters, lowercase letters, and digits or special characters",
          path: ["JWT_SECRET"],
        });
      }

      // #1253: JWT_SECRET already rejected its own .env.example placeholder
      // above, but FIELD_ENCRYPTION_KEY and INTER_SERVICE_SECRET accepted
      // theirs unchanged. ADMIN_API_KEY has no known .env.example default
      // (it's optional, with none committed), so it is checked the same
      // way for defense in depth, but only when a value is actually set.
      const DEV_PLACEHOLDER_SECRETS = [
        "change-me-to-a-long-random-encryption-key-before-prod",
        "dev-inter-service-secret-min-16-chars",
      ];
      const DEV_PLACEHOLDER_SUBSTRINGS = [
        "change-me",
        "please-change",
        "development",
        "dev-",
      ];
      const rejectIfDevPlaceholder = (
        value: string | undefined,
        fieldName: "FIELD_ENCRYPTION_KEY" | "INTER_SERVICE_SECRET" | "ADMIN_API_KEY",
      ) => {
        if (!value) return;
        if (DEV_PLACEHOLDER_SECRETS.includes(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${fieldName} cannot be a default development value in production`,
            path: [fieldName],
          });
          return;
        }
        const lowerValue = value.toLowerCase();
        if (DEV_PLACEHOLDER_SUBSTRINGS.some((kw) => lowerValue.includes(kw))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${fieldName} cannot contain development placeholders (e.g., 'change-me', 'please-change', 'development', 'dev-')`,
            path: [fieldName],
          });
        }
      };
      rejectIfDevPlaceholder(data.FIELD_ENCRYPTION_KEY, "FIELD_ENCRYPTION_KEY");
      rejectIfDevPlaceholder(data.INTER_SERVICE_SECRET, "INTER_SERVICE_SECRET");
      rejectIfDevPlaceholder(data.ADMIN_API_KEY, "ADMIN_API_KEY");

      // #1252: min(1) alone lets a placeholder like "GA_TEST" pass. Reject
      // anything that isn't a well-formed Stellar strkey of the expected
      // kind before a service ever starts in production.
      if (!validateStellarContractId(data.SETTLEMENT_CONTRACT_ID)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "SETTLEMENT_CONTRACT_ID must be a valid Soroban contract strkey (C...) in production",
          path: ["SETTLEMENT_CONTRACT_ID"],
        });
      }
      if (!validateStellarContractId(data.GOVERNANCE_CONTRACT_ID)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "GOVERNANCE_CONTRACT_ID must be a valid Soroban contract strkey (C...) in production",
          path: ["GOVERNANCE_CONTRACT_ID"],
        });
      }
      if (!validateStellarPublicKey(data.ADMIN_ADDRESS)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "ADMIN_ADDRESS must be a valid Stellar Ed25519 public key (G...) in production",
          path: ["ADMIN_ADDRESS"],
        });
      }
      if (!validateStellarSecretKey(data.ADMIN_SECRET)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "ADMIN_SECRET must be a valid Stellar Ed25519 secret seed (S...) in production",
          path: ["ADMIN_SECRET"],
        });
      }
    }
  })
  .refine((data) => data.QUOTE_MIN_AGE_MS < data.QUOTE_MAX_LIFETIME_MS, {
    message: "QUOTE_MIN_AGE_MS must be less than QUOTE_MAX_LIFETIME_MS",
  })
  .refine((data) => data.DEFAULT_SLIPPAGE_BPS <= data.MAX_SLIPPAGE_BPS, {
    message:
      "DEFAULT_SLIPPAGE_BPS must be less than or equal to MAX_SLIPPAGE_BPS",
  });

export type Env = Omit<
  z.infer<typeof EnvSchema>,
  "ALLOWED_ORIGINS" | "CONTRACT_IDS" | "FEATURE_FLAGS" | "ALLOWED_EMAIL_DOMAINS" | "WEBHOOK_TEST_ALLOWED_HOSTS"
> & {
  ALLOWED_ORIGINS: string[];
  CONTRACT_IDS: string[];
  ALLOWED_EMAIL_DOMAINS: string[];
  FEATURE_FLAGS: string[];
  WEBHOOK_TEST_ALLOWED_HOSTS: string[];
};

// For string length issues, appends the received length (e.g. "(got 8)") rather
// than the raw value itself, so secrets are never echoed into logs.
function formatEnvIssue(
  issue: z.ZodIssue,
  env: Record<string, unknown>,
): string {
  const path = issue.path.join(".");
  const rawValue = env[path];
  const detail =
    (issue.code === "too_small" || issue.code === "too_big") &&
    typeof rawValue === "string"
      ? ` (got ${rawValue.length})`
      : "";
  return `  ${path}: ${issue.message}${detail}`;
}

// Which service is validating its environment (#1254). Fields that only one
// service actually reads (GOOGLE_CLIENT_ID today) are optional in the base
// EnvSchema and enforced here instead, per service, so fx-engine,
// settlement-engine, and indexer are never forced to configure secrets they
// never use. Defaults to "api-gateway" — the strictest option — so any
// existing caller that doesn't pass `service` keeps its current behavior.
export type ServiceName = "api-gateway" | "fx-engine" | "settlement-engine" | "indexer";

const SERVICE_SPECIFIC_REQUIRED_KEYS: Record<ServiceName, readonly (keyof Env)[]> = {
  "api-gateway": ["GOOGLE_CLIENT_ID"],
  "fx-engine": [],
  "settlement-engine": [],
  indexer: [],
};

export function validateEnv(env: Record<string, unknown>, service: ServiceName = "api-gateway"): Env {
  const { origins, error: originsError } = resolveAllowedOrigins(env);
  if (originsError) {
    throw new Error(
      `\n[BettaPay] Invalid or missing environment variables:\n  ALLOWED_ORIGINS: ${originsError}\n`,
    );
  }

  try {
    const parsed = EnvSchema.parse(env);

    const missingServiceKeys = SERVICE_SPECIFIC_REQUIRED_KEYS[service].filter((key) => {
      const value = parsed[key as keyof typeof parsed];
      return value === undefined || value === "";
    });
    if (missingServiceKeys.length > 0) {
      throw new Error(
        `\n[BettaPay] Invalid or missing environment variables:\n${missingServiceKeys
          .map((key) => `  ${String(key)}: is required for ${service}`)
          .join("\n")}\n`,
      );
    }

    const contractIds = (parsed.CONTRACT_IDS ?? parsed.SETTLEMENT_CONTRACT_ID)
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);

    if (contractIds.length === 0) {
      throw new Error(
        "\n[BettaPay] Invalid or missing environment variables:\n  CONTRACT_IDS: at least one contract ID must be provided\n",
      );
    }

    // Issue #910 — Stellar contract strkeys must start with 'C' and be 56
    // base32 chars (A-Z, 2-7). A malformed ID at startup indicates a config
    // error that would silently break all on-chain interactions.
    const CONTRACT_STRKEY_RE = /^C[A-Z2-7]{55}$/;
    const invalidContractIds = contractIds.filter((id) => !CONTRACT_STRKEY_RE.test(id));
    if (invalidContractIds.length > 0) {
      throw new Error(
        `\n[BettaPay] Invalid or missing environment variables:\n  CONTRACT_IDS: the following are not valid Stellar contract strkeys: ${invalidContractIds.join(", ")}\n`,
      );
    }

    return {
      ...parsed,
      ALLOWED_ORIGINS: origins,
      CONTRACT_IDS: contractIds,
      ALLOWED_EMAIL_DOMAINS: parsed.ALLOWED_EMAIL_DOMAINS
        ? parsed.ALLOWED_EMAIL_DOMAINS.split(",")
            .map((d) => d.trim().toLowerCase())
            .filter(Boolean)
        : [],
      FEATURE_FLAGS: parsed.FEATURE_FLAGS
        ? parsed.FEATURE_FLAGS.split(",")
            .map((f) => f.trim().toLowerCase())
            .filter(Boolean)
        : [],
      WEBHOOK_TEST_ALLOWED_HOSTS: parsed.WEBHOOK_TEST_ALLOWED_HOSTS
        ? parsed.WEBHOOK_TEST_ALLOWED_HOSTS.split(",")
            .map((h) => h.trim().toLowerCase())
            .filter(Boolean)
        : ["example.com", "*.example.com", "webhook.site"],
    };
  } catch (error) {
    if (error instanceof z.ZodError) {
      const message = error.errors
        .map((e) => formatEnvIssue(e, env))
        .join("\n");
      throw new Error(
        `\n[BettaPay] Invalid or missing environment variables:\n${message}\n`,
      );
    }
    throw error;
  }
}

// #759 — routes the config-validation failure message through a structured
// logger instead of a bare console write, so it's subject to the same level
// control and shape as the rest of a service's logs. `log` is optional (no
// new required parameter for existing `validateEnvOrExit` callers); when
// omitted, falls back to `console.error` so the message is never silently
// dropped for callers that haven't wired a logger through yet.
export function reportValidationConfigIssue(
  message: string,
  log?: { error(obj: unknown, msg: string): void },
): void {
  if (log) {
    log.error({}, message);
  } else {
    console.error(message);
  }
}

// Wraps validateEnv() for use at service startup: logs a single clean,
// human-readable message (no stack trace) and exits with code 1 on failure,
// so misconfiguration is caught fast instead of surfacing later at runtime.
export function validateEnvOrExit(
  env: Record<string, unknown>,
  log?: { error(obj: unknown, msg: string): void },
  service?: ServiceName,
): Env {
  try {
    return validateEnv(env, service);
  } catch (error) {
    reportValidationConfigIssue(
      error instanceof Error ? error.message : String(error),
      log,
    );
    return process.exit(1);
  }
}

export * from './prisma-pool-metrics.js';
export * from './encryption.js';
export * from './batch-scan.js';
export * from './idempotency.js';
