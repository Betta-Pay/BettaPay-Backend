import type { PrismaClient } from '@prisma/client';

/**
 * Namespaces single-settlement idempotency keys by merchantId so two
 * different merchants using the same Idempotency-Key header never collide (#1231).
 */
export function buildSettlementIdempotencyKey(
  merchantId: string,
  idempotencyKey: string,
): string {
  return `idempotency:${merchantId}:${idempotencyKey}`;
}

/**
 * Namespaces bulk-settlement idempotency lock keys by merchantId (#1231).
 */
export function buildBulkIdempotencyKey(
  merchantId: string,
  idempotencyKey: string,
): string {
  return `idempotency:bulk:${merchantId}:${idempotencyKey}`;
}

/**
 * Namespaces bulk-settlement cached response keys by merchantId (#1231).
 */
export function buildBulkResponseIdempotencyKey(
  merchantId: string,
  idempotencyKey: string,
): string {
  return `idempotency:bulk_res:${merchantId}:${idempotencyKey}`;
}

export interface CompensateBulkOptions {
  prisma: Pick<PrismaClient, 'settlement'>;
  settlementIds: string[];
  redis?: { del: (...keys: string[]) => Promise<unknown> };
  merchantId?: string;
  idempotencyKey?: string;
}

/**
 * Compensates for a failed `settlementQueue.addBulk` call by removing the
 * orphaned DB settlement rows and releasing any Redis bulk idempotency lock
 * so the caller can safely retry (#1231).
 */
export async function compensateBulkQueueFailure({
  prisma,
  settlementIds,
  redis,
  merchantId,
  idempotencyKey,
}: CompensateBulkOptions): Promise<void> {
  if (settlementIds.length > 0 && typeof prisma.settlement?.deleteMany === 'function') {
    await prisma.settlement.deleteMany({
      where: { id: { in: settlementIds } },
    });
  }

  if (redis && merchantId && idempotencyKey) {
    await redis
      .del(
        buildBulkIdempotencyKey(merchantId, idempotencyKey),
        buildBulkResponseIdempotencyKey(merchantId, idempotencyKey),
      )
      .catch(() => {});
  }
}

