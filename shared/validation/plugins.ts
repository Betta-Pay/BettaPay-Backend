import { FastifyInstance, FastifyError, FastifyBaseLogger, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import crypto from 'crypto';
import { createErrorResponse, ErrorCodes } from './index.js';

// Makes `fastify.serviceAuth` available as a typed decorator/preValidation hook.
declare module 'fastify' {
  interface FastifyInstance {
    serviceAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    adminAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export type ErrorClass = 'fatal' | 'transient' | 'validation' | 'security' | 'business';

/**
 * Classify an error into an alerting-friendly category.
 *
 * - `fatal`      — infrastructure outage (DB unreachable, OOM, unhandled crash)
 * - `transient`  — retryable (rate limit, timeout, temporary upstream failure)
 * - `validation` — bad input (Zod, Prisma unique constraint, invalid request)
 * - `security`   — auth/authz failure (401, 403, invalid token)
 * - `business`   — domain rule violation (insufficient funds, duplicate settlement)
 */
export function classifyError(error: unknown, statusCode?: number): ErrorClass {
  // Prisma error codes
  const prismaCode = (error as { code?: string }).code;
  if (prismaCode === 'P1001' || prismaCode === 'P1002' || prismaCode === 'P1017') {
    return 'fatal'; // DB unreachable / connection refused
  }
  if (prismaCode === 'P2002' || prismaCode === 'P2025') {
    return 'validation'; // unique constraint / record not found
  }

  // Zod validation errors
  if (error instanceof z.ZodError) {
    return 'validation';
  }

  // Fastify rate-limit
  if ((error as { statusCode?: number }).statusCode === 429) {
    return 'transient';
  }

  // HTTP status-based classification
  if (statusCode === 401 || statusCode === 403) {
    return 'security';
  }
  if (statusCode === 400 || statusCode === 422) {
    return 'validation';
  }
  if (statusCode === 503 || statusCode === 504) {
    return 'transient';
  }

  // Network / timeout errors
  const msg = String((error as Error).message ?? '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('econnrefused') || msg.includes('enotfound')) {
    return 'transient';
  }

  return 'fatal';
}

// #1260: `/key/i` and `/token/i` matched *any* field name containing those
// substrings anywhere, so a perfectly benign field like `idempotencyKey`
// got its validation error redacted along with real secrets. Replaced
// with patterns targeting actual secret field names: `apiKey`/`privateKey`
// (specific, not a bare "key" substring match), `\btoken\b` (only a field
// literally named `token`, not `idempotencyKey`/`accessToken`/
// `idempotencyToken` — camelCase and snake_case names have no `\b` word
// boundary before the embedded "token"/"key"). `secretKey`/`signingSecret`
// are already covered by `/secret/i`; `password` had no pattern at all
// before this and is added.
export const PII_FIELD_PATTERNS = [
  /email/i,
  /address/i,
  /secret/i,
  /password/i,
  /apiKey/i,
  /privateKey/i,
  /\btoken\b/i,
];

export function isPiiField(path: (string | number)[]): boolean {
  return path.some((segment) =>
    typeof segment === 'string' && PII_FIELD_PATTERNS.some((re) => re.test(segment))
  );
}

export function redactPiiFromDetails(details: unknown): unknown {
  if (!Array.isArray(details)) return details;
  return details.map((item: Record<string, unknown>) => {
    const path: (string | number)[] = Array.isArray(item.path)
      ? (item.path as (string | number)[])
      : typeof item.instancePath === 'string'
        ? item.instancePath.split('/').filter(Boolean)
        : [];
    if (isPiiField(path)) {
      return { ...item, message: '[REDACTED]', received: undefined, data: undefined, value: undefined, params: undefined };
    }
    return item;
  });
}

// Filesystem stack paths (…/src/index.ts, /usr/lib/….js) are redacted, but
// API route paths (/api/…) must survive so error messages keep their URL
// context. The regex below requires a directory component (dir/file.ext) to
// avoid matching bare filenames, and sanitizeErrorMessage skips /api/ matches.
const LEAK_PATTERNS = [
  /node_modules[/\\]/g,
  /\/[\w.-]+\/[\w/.-]*\.(?:ts|js|json)/g,
  /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET/gi,
  /postgres(ql)?(ql)?|mysql|redis|mongodb/gi,
  /at\s+\S+\s+\([^)]*\)/g,
  /\/home\/|\/usr\/|\/var\/|\/etc\//g,
  /password|secret|token|credential/gi,
];

export function sanitizeErrorMessage(message: string): string {
  let sanitized = message;
  for (const pattern of LEAK_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match) =>
      match.startsWith('/api/') ? match : '[FILTERED]',
    );
  }
  return sanitized;
}

export function registerErrorHandler(fastify: FastifyInstance, customLogger?: FastifyBaseLogger) {
  fastify.setErrorHandler((error, request, reply) => {
    const logger = customLogger || request.log || fastify.log;
    const reqId = request.id;

    if (error instanceof z.ZodError) {
      const response = createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'Invalid request data', redactPiiFromDetails(error.errors), reqId);
      return reply.code(400).send(response);
    }

    if ((error as FastifyError).statusCode) {
      const fastifyErr = error as FastifyError & { validation?: unknown };
      // #911 — normalise Fastify's body-limit failure into the shared typed
      // envelope so clients branch on PAYLOAD_TOO_LARGE rather than the
      // framework-specific FST_ERR_CTP_BODY_TOO_LARGE string.
      if (fastifyErr.statusCode === 413) {
        return reply
          .code(413)
          .send(
            createErrorResponse(
              ErrorCodes.PAYLOAD_TOO_LARGE,
              'Request body exceeds the maximum allowed size',
              undefined,
              reqId,
            ),
          );
      }
      const code = fastifyErr.code || ErrorCodes.INVALID_REQUEST;
      const details = fastifyErr.validation ? redactPiiFromDetails(fastifyErr.validation) : undefined;
      const response = createErrorResponse(code, sanitizeErrorMessage(fastifyErr.message), details, reqId);
      return reply.code(fastifyErr.statusCode!).send(response);
    }

    // Generic fallback for unhandled errors — assign a referenceId so the
    // client can quote it when reporting the problem, and the server log entry
    // ties back to exactly that request. The body uses the standard error
    // envelope (#666) so clients can branch on `error.code` during an incident
    // exactly as they do for every other failure; the referenceId travels in
    // `error.details` rather than replacing the envelope.
    const referenceId = crypto.randomUUID();
    const errorClass = classifyError(error);
    const errObj = error instanceof Error ? error : new Error(String(error));
    logger.error(
      { err: errObj, reqId: request.id, referenceId, errorClass, stack: errObj.stack },
      'Unhandled internal error',
    );

    return reply.code(500).send(
      createErrorResponse(
        ErrorCodes.INTERNAL_ERROR,
        'Internal Server Error',
        { referenceId },
        reqId,
      ),
    );
  });

  // Fastify's onError lifecycle hook fires after the error handler has run.
  // It must never send a response — reply.send() here triggers
  // FST_ERR_SEND_UNDEFINED_ERR or corrupts an already-sent reply. The
  // fallback error envelope (500 + referenceId) is produced by the
  // setErrorHandler above; this hook only records the panic for observability.
  fastify.addHook('onError', async (request, reply, error) => {
    if (reply.sent) return;

    const logger = customLogger || request.log || fastify.log;
    const referenceId = crypto.randomUUID();
    const errorClass = classifyError(error, reply.statusCode);
    const errObj = error instanceof Error ? error : new Error(String(error));

    logger.error(
      { err: errObj, reqId: request.id, referenceId, errorClass, stack: errObj.stack },
      'Panic recovery: unhandled error reached onError hook',
    );
  });
}

/**
 * Build a Set-Cookie header value for a CSRF cookie with transport-aware
 * Secure flag logic (#560).
 *
 * Previously the Secure flag was tied to NODE_ENV === 'production', which
 * meant staging HTTPS environments in NODE_ENV=development served cookies
 * without the Secure flag. This helper inspects the actual request protocol
 * (via the `protocol` field or `x-forwarded-proto` header) instead.
 *
 * @param name   cookie name
 * @param value  cookie value
 * @param request the incoming request (used to detect HTTPS)
 */
export function buildCsrfCookieHeader(
  name: string,
  value: string,
  request: { protocol?: string; headers?: Record<string, string | string[] | undefined> },
): string {
  const proto =
    request.protocol ||
    (Array.isArray(request.headers?.['x-forwarded-proto'])
      ? request.headers!['x-forwarded-proto'][0]
      : request.headers?.['x-forwarded-proto']) ||
    'http';
  const isHttps = proto.toLowerCase() === 'https';

  const parts = [`${name}=${value}`, 'Path=/', 'SameSite=Strict', 'HttpOnly'];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/**
 * Constant-time string equality. Avoids leaking secret length/contents through
 * early-exit timing. Returns false for length mismatches (after a same-length
 * compare to keep timing uniform).
 */
export function timingSafeStrEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Build a Fastify preValidation handler that authenticates inter-service calls.
 *
 * Internal (service-to-service) endpoints should present the shared
 * `INTER_SERVICE_SECRET` in the `x-service-token` header. Requests without a
 * valid token are rejected with 401 before the route handler runs.
 *
 * Accepts either a single secret string or an array of valid secrets to
 * support key rotation: during a rotation window both the old and new key
 * are accepted. Once all consumers have switched, the old key can be removed.
 *
 * @param secret a single secret string, or an array of valid secrets
 */
export function createServiceAuth(
  secret: string | string[],
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const secrets = Array.isArray(secret) ? secret : [secret];

  if (secrets.length === 0 || secrets.some((s) => !s)) {
    throw new Error('createServiceAuth: at least one non-empty INTER_SERVICE_SECRET is required');
  }

  // Compile-time dev-only guard (#548): the bypass flag must never be active
  // in production. If NODE_ENV is production and any secret looks like a
  // default/placeholder, throw immediately at startup so the misconfiguration
  // is caught before any request is served.
  if (process.env.NODE_ENV === 'production') {
    for (const s of secrets) {
      const lower = s.toLowerCase();
      if (
        lower.includes('dev-') ||
        lower.includes('test') ||
        lower.includes('change-me') ||
        lower === 'inter-service-secret-value'
      ) {
        throw new Error(
          'createServiceAuth: INTER_SERVICE_SECRET appears to be a development/test value. ' +
          'Set a strong secret before deploying to production.',
        );
      }
    }
  }

  return async function serviceAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = request.headers['x-service-token'];
    const token = Array.isArray(header) ? header[0] : header;

    const valid = token && secrets.some((s) => timingSafeStrEqual(token, s));
    if (!valid) {
      const reason = !token ? 'missing_token' : 'invalid_token';
      const callerHint = token ? `${token.slice(0, 4)}***` : null;
      request.log?.warn(
        {
          reqId: request.id,
          route: `${request.method} ${request.url}`,
          caller: callerHint,
          reason,
        },
        'serviceAuth: rejected',
      );
      return reply
        .code(401)
        .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Invalid or missing service token'));
    }
  };
}

/**
 * Decorate a Fastify instance with `serviceAuth` so routes can use
 * `preValidation: [fastify.serviceAuth]` to require a valid service token.
 */
export function registerServiceAuth(fastify: FastifyInstance, secret: string | string[]): void {
  fastify.decorate('serviceAuth', createServiceAuth(secret));
}

/**
 * Issue #908 — Create a preValidation hook that checks `x-admin-api-key`
 * against the supplied secret using a timing-safe comparison, preventing
 * timing-based enumeration of the key.
 */
export function createAdminApiKeyAuth(
  secret: string,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  if (!secret || secret.length < 32) {
    throw new Error('createAdminApiKeyAuth: secret must be at least 32 characters');
  }

  return async function adminApiKeyAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = request.headers['x-admin-api-key'];
    const key = Array.isArray(header) ? header[0] : header;

    const valid = key && timingSafeStrEqual(key, secret);
    if (!valid) {
      const reason = !key ? 'missing_key' : 'invalid_key';
      request.log?.warn(
        { reqId: request.id, route: `${request.method} ${request.url}`, reason },
        'adminApiKeyAuth: rejected',
      );
      return reply
        .code(401)
        .send(createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Invalid or missing admin API key'));
    }
  };
}
