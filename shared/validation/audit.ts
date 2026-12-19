import type { FastifyRequest } from 'fastify';

export interface AuditLogPrismaWriteClient {
  auditLog: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
  };
}

export interface AuditLogLogger {
  warn?: (obj: object, msg?: string) => void;
}

export interface AuditLogRequestLike {
  headers?: Record<string, unknown>;
  ip?: string | null;
  // Fastify JWT decorates `user` as string | object | Buffer — narrow at use sites.
  user?: unknown;
}

export function parseTrustedProxyCount(raw: string | undefined): number {
  const parsed = raw !== undefined ? parseInt(raw, 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseForwardedFor(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.join(',') : value;
  if (typeof raw !== 'string') return [];
  return raw.split(',').map((hop) => hop.trim()).filter(Boolean);
}

function parseRealIp(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw.split(',')[0].trim() : '';
}

/**
 * Read Fastify's resolved client address. `trustProxy` is configured on the
 * server from TRUSTED_PROXY_COUNT, so forwarded headers have already been
 * interpreted consistently before any rate-limit, reputation, or audit use.
 */
export function getClientIp(
  request: AuditLogRequestLike,
  trustedProxyCount?: number,
): string {
  const peerIp = typeof request.ip === 'string' ? request.ip.trim() : '';
  if (trustedProxyCount === undefined || trustedProxyCount <= 0) return peerIp;

  const hops = parseForwardedFor(request.headers?.['x-forwarded-for']);
  if (hops.length > 0) {
    const chain = [...hops, peerIp];
    return chain[Math.max(0, chain.length - 1 - trustedProxyCount)] || peerIp;
  }

  return parseRealIp(request.headers?.['x-real-ip']) || peerIp;
}

function getRequestIp(request?: AuditLogRequestLike | null): string | null {
  if (!request) return null;
  return getClientIp(request) || null;
}

function getActorFromRequest(request?: AuditLogRequestLike | null): {
  actorId: string | null;
  actorType: string | null;
} {
  const user = request?.user as Record<string, unknown> | undefined;
  const candidateId =
    (user?.sub as string | undefined) ??
    (user?.id as string | undefined) ??
    (user?.merchantId as string | undefined) ??
    (user?.ownerId as string | undefined);

  if (candidateId) {
    return {
      actorId: candidateId,
      actorType: (user?.type as string | undefined) ?? (user?.actorType as string | undefined) ?? 'user',
    };
  }

  const serviceToken = request?.headers?.['x-service-token'];
  if (typeof serviceToken === 'string' || Array.isArray(serviceToken)) {
    return { actorId: 'service', actorType: 'service' };
  }

  return { actorId: null, actorType: null };
}

const SENSITIVE_AUDIT_KEYS = new Set([
  'secret',
  'signingsecret',
  'signing_secret',
  'password',
  'token',
]);

function isSensitiveAuditKey(key: string): boolean {
  return SENSITIVE_AUDIT_KEYS.has(key.toLowerCase());
}

function redactSensitiveAudit(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveAudit(item));
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSensitiveAuditKey(key)) {
      result[key] = '[REDACTED]';
    } else {
      result[key] = redactSensitiveAudit(val);
    }
  }
  return result;
}

function bigintJsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return value;
}

export function serializeChanges(changes: unknown): Record<string, unknown> | null {
  if (changes === undefined || changes === null) return null;

  if (typeof changes === 'bigint') {
    return { value: changes.toString() };
  }

  if (typeof changes === 'object') {
    const redacted = redactSensitiveAudit(changes);
    return JSON.parse(JSON.stringify(redacted, bigintJsonReplacer)) as Record<string, unknown>;
  }

  return { value: changes };
}

export function createAuditLogger(
  defaultPrisma: AuditLogPrismaWriteClient,
  logger?: AuditLogLogger,
) {
  return async function logAuditEvent(
    action: string,
    entityType: string,
    entityId: string,
    changes: unknown,
    request?: AuditLogRequestLike | null,
    prismaClient: AuditLogPrismaWriteClient = defaultPrisma,
  ): Promise<void> {
    try {
      const { actorId, actorType } = getActorFromRequest(request);
      await prismaClient.auditLog.create({
        data: {
          action,
          entityType,
          entityId,
          actorId,
          actorType,
          changes: serializeChanges(changes) ?? {},
          ipAddress: getRequestIp(request),
          createdAt: new Date(),
        },
      });
    } catch (error) {
      logger?.warn?.(
        { err: error, action, entityType, entityId },
        'Audit logging failed',
      );
    }
  };
}

export type AuditLogRequest = FastifyRequest;
