/**
 * Prisma adapter helpers for the settlement engine (#543).
 *
 * These helpers replace raw `prisma.settlement.upsert` / unconditional `update`
 * calls with a concurrency-safe pattern:
 *
 *   - Creation uses `create` and relies on the `@unique` constraints on
 *     `id` and `idempotencyKey` as the database-level race guard. A P2002
 *     unique-constraint violation is translated into a deterministic lookup
 *     of the existing record.
 *   - Updates use an optimistic lock on `version`. The caller must supply the
 *     version it read; the update only succeeds if the row still has that
 *     version, and the helper atomically increments it. A stale version
 *     produces a `VersionConflictError` instead of silently overwriting a
 *     concurrent writer.
 */

import type { PrismaClient, Prisma, Settlement } from '@prisma/client';
import { SETTLEMENT_STATUS_TRANSITIONS } from '@bettapay/validation';
import { SETTLEMENT_QUERY_TIMEOUT_MS } from './settlement-properties.js';

type PrismaLike = PrismaClient | Prisma.TransactionClient;

interface DatabaseErrorLike {
  code?: string;
  message?: string;
}

export class VersionConflictError extends Error {
  constructor(
    public readonly entityType: string,
    public readonly entityId: string,
    public readonly expectedVersion: number,
  ) {
    super(
      `Version conflict on ${entityType} ${entityId}: expected version ${expectedVersion}`,
    );
    this.name = 'VersionConflictError';
  }
}

export class UniqueConstraintError extends Error {
  constructor(
    message = 'Unique constraint violation while creating settlement',
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'UniqueConstraintError';
  }
}

/**
 * QueryTimeoutError is thrown when a Prisma query exceeds the configured
 * statement timeout (#923).
 *
 * Maps PostgreSQL error code 57014 (query_canceled) to a typed error that
 * the settlement worker can recognize and handle as a retryable failure.
 */
export class QueryTimeoutError extends Error {
  constructor(
    public readonly operation: string,
    public readonly timeoutMs: number,
    public readonly cause?: unknown,
  ) {
    super(
      `Query timeout: ${operation} exceeded ${timeoutMs}ms statement timeout`,
    );
    this.name = 'QueryTimeoutError';
  }
}

export type CreateSettlementInput = Prisma.SettlementUncheckedCreateInput;

/**
 * Wraps a Prisma operation with a statement timeout (#923).
 *
 * Sets a PostgreSQL statement_timeout before the operation and clears it after.
 * If the query exceeds the timeout, PostgreSQL raises error code 57014
 * (query_canceled), which is mapped to QueryTimeoutError.
 *
 * @param prisma - PrismaClient or TransactionClient
 * @param operation - Human-readable operation name for error messages
 * @param fn - Async function that performs the Prisma operation
 * @param timeoutMs - Statement timeout in milliseconds (default from config)
 * @returns The result of the operation
 * @throws QueryTimeoutError if the operation exceeds the timeout
 */
async function withQueryTimeout<T>(
  prisma: PrismaLike,
  operation: string,
  fn: (tx: PrismaLike) => Promise<T>,
  timeoutMs: number = SETTLEMENT_QUERY_TIMEOUT_MS,
): Promise<T> {
  try {
    // SET LOCAL statement_timeout only takes effect inside an explicit
    // BEGIN...COMMIT block (#1232). When given a top-level PrismaClient, wrap
    // the query in prisma.$transaction so PostgreSQL scopes the timeout to
    // the transaction and automatically resets it on commit/rollback without
    // leaking to pooled connections.
    if ('$transaction' in prisma && typeof prisma.$transaction === 'function') {
      return await (prisma as PrismaClient).$transaction(async (tx) => {
        if (typeof (tx as any).$executeRawUnsafe === 'function') {
          await (tx as any).$executeRawUnsafe(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
        }
        return await fn(tx);
      });
    }

    if (typeof (prisma as any).$executeRawUnsafe === 'function') {
      await (prisma as any).$executeRawUnsafe(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
    }
    return await fn(prisma);
  } catch (err: unknown) {
    const error = err as DatabaseErrorLike;
    // PostgreSQL error code 57014 = query_canceled (statement timeout)
    if (error?.code === '57014' || error?.message?.includes('statement timeout')) {
      throw new QueryTimeoutError(operation, timeoutMs, err);
    }
    throw err;
  }
}

/**
 * Create a settlement using `create` (not `upsert`) and handle the unique
 * constraints on `id` and `idempotencyKey` as a concurrency guard.
 *
 * If the create fails with Prisma error P2002, we re-query the existing
 * record by its unique identifier so the caller can return the same entity
 * to both winning and losing racers.
 *
 * Query timeout (#923): All operations run under the configured statement
 * timeout to prevent slow queries from holding connection-pool slots.
 */
export async function createSettlementWithUniqueGuard(
  prisma: PrismaLike,
  data: CreateSettlementInput,
): Promise<Settlement> {
  return withQueryTimeout(prisma, 'createSettlement', async (tx) => {
    try {
      return await tx.settlement.create({ data });
    } catch (err: unknown) {
      const error = err as DatabaseErrorLike;
      if (error?.code === 'P2002') {
        // A concurrent request won the race. Return the existing settlement
        // keyed by id or idempotencyKey, whichever is present in the payload.
        const id = typeof data.id === 'string' ? data.id : undefined;
        const existingById = id
          ? await tx.settlement.findUnique({ where: { id } })
          : null;
        if (existingById) return existingById;

        const idempotencyKey =
          typeof data.idempotencyKey === 'string' ? data.idempotencyKey : undefined;
        // #1263: idempotencyKey is now unique only as part of
        // [merchantId, idempotencyKey], not on its own.
        if (idempotencyKey && typeof data.merchantId === 'string') {
          const existingByKey = await tx.settlement.findUnique({
            where: {
              merchantId_idempotencyKey: {
                merchantId: data.merchantId,
                idempotencyKey,
              },
            },
          });
          if (existingByKey) return existingByKey;
        }

        throw new UniqueConstraintError(
          'Settlement unique constraint violated but existing record not found',
          err,
        );
      }
      throw err;
    }
  });
}

/**
 * Atomically transition a settlement's status.
 *
 * The valid source statuses (derived from SETTLEMENT_STATUS_TRANSITIONS, plus
 * the target itself for idempotent writes) are enforced in the UPDATE's WHERE
 * clause, so the check and the write are a single statement. Two workers racing
 * with conflicting transitions cannot both succeed: the loser matches 0 rows and
 * receives an "Invalid status transition" error.
 */
export async function transitionSettlementStatus(
  prisma: PrismaLike,
  id: string,
  next: string,
  data: Prisma.SettlementUncheckedUpdateManyInput = {},
): Promise<Settlement> {
  const allowedFrom = Object.entries(SETTLEMENT_STATUS_TRANSITIONS)
    .filter(([, targets]) => targets.includes(next))
    .map(([from]) => from)
    .concat(next);

  const result = await prisma.settlement.updateMany({
    where: { id, status: { in: allowedFrom as any } },
    data: { ...data, status: next as any },
  });

  if (result.count === 0) {
    const current = await prisma.settlement.findUnique({
      where: { id },
      select: { status: true },
    });
    if (!current) throw new Error(`Settlement ${id} not found`);
    throw new Error(`Invalid status transition from ${current.status} to ${next}`);
  }

  const updated = await prisma.settlement.findUnique({ where: { id } });
  if (!updated) throw new Error(`Settlement ${id} not found`);
  return updated;
}

/**
 * Update a settlement with an optimistic version check.
 *
 * The update only succeeds if the current `version` equals `expectedVersion`.
 * On success, `version` is atomically incremented by 1. On mismatch, a
 * `VersionConflictError` is thrown so callers can reject the request or
 * retry with fresh state.
 *
 * Query timeout (#923): All operations run under the configured statement
 * timeout to prevent slow queries from holding connection-pool slots.
 */
export async function updateSettlementWithOptimisticLock<
  T extends Prisma.SettlementUncheckedUpdateManyInput,
>(
  prisma: PrismaLike,
  {
    id,
    expectedVersion,
    data,
  }: {
    id: string;
    expectedVersion: number;
    data: T;
  },
): Promise<Settlement> {
  return withQueryTimeout(prisma, 'updateSettlement', async (tx) => {
    const result = await tx.settlement.updateMany({
      where: { id, version: expectedVersion },
      data: { ...data, version: { increment: 1 } } as Prisma.SettlementUncheckedUpdateManyInput,
    });

    if (result.count === 0) {
      throw new VersionConflictError('Settlement', id, expectedVersion);
    }

    const updated = await tx.settlement.findUnique({ where: { id } });
    if (!updated) {
      throw new VersionConflictError('Settlement', id, expectedVersion);
    }

    return updated;
  });
}
