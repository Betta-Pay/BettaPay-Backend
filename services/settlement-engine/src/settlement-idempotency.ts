/**
 * settlement-idempotency.ts
 *
 * Canonical payload hashing for POST /api/settlements idempotency replays.
 *
 * An Idempotency-Key must always map to the same request parameters. The hash
 * covers the fields that define the settlement (merchant, amount, asset) in a
 * fixed key order with a normalised amount, so `"100"` and `"100.00"` are the
 * same payload while a different amount or merchant is a key collision.
 * No I/O — safe to import in tests.
 */

import * as crypto from 'crypto';
import BigNumber from 'bignumber.js';

export interface SettlementPayloadFields {
  merchantId: string;
  amount: string;
  asset: string;
}

/** Redis key holding the canonical payload hash for an idempotency key. */
export function idempotencyHashKey(idempotencyKey: string): string {
  return `idempotency:hash:${idempotencyKey}`;
}

// #1259: `index.ts` already imported `buildSettlementIdempotencyKey`,
// `buildBulkIdempotencyKey`, `buildBulkResponseIdempotencyKey`, and
// `compensateBulkQueueFailure` from this file, but none of the four were
// ever defined here — a missing named export fails the whole module's
// static import at load time, so services/settlement-engine could not
// start at all. Restored below, inferred from each function's own call
// site in index.ts. `buildSettlementIdempotencyKey`'s own callers are
// replaced by `withIdempotency` as part of #1259's actual scope (the
// single-settlement and payment creation routes); the three bulk-endpoint
// helpers are restored as a necessary prerequisite only -- the bulk
// endpoint's own idempotency correctness is a separate, larger task this
// issue does not cover.

/** Merchant-scoped idempotency claim key for a single settlement (#1259 prerequisite). */
export function buildSettlementIdempotencyKey(merchantId: string, idempotencyKey: string): string {
  return `${merchantId}:${idempotencyKey}`;
}

/** Merchant-scoped idempotency claim key for a bulk settlement batch. */
export function buildBulkIdempotencyKey(merchantId: string, idempotencyKey: string): string {
  return `idempotency:bulk:${merchantId}:${idempotencyKey}`;
}

/** Merchant-scoped key caching the full response payload for a bulk settlement replay. */
export function buildBulkResponseIdempotencyKey(merchantId: string, idempotencyKey: string): string {
  return `idempotency:bulk:response:${merchantId}:${idempotencyKey}`;
}

export interface CompensateBulkQueueFailureDeps {
  prisma: { settlement: { deleteMany: (args: { where: { id: { in: string[] } } }) => Promise<unknown> } };
  settlementIds: string[];
  redis: { del: (key: string) => Promise<unknown> };
  merchantId: string;
  idempotencyKey?: string;
}

/**
 * Called when settlements were created but could not be enqueued for
 * processing: deletes the now-orphaned settlement rows and releases the
 * Redis idempotency claim so the caller's retry isn't permanently blocked
 * by a batch that was never actually queued.
 */
export async function compensateBulkQueueFailure(
  deps: CompensateBulkQueueFailureDeps,
): Promise<void> {
  const { prisma, settlementIds, redis, idempotencyKey } = deps;
  if (settlementIds.length > 0) {
    await prisma.settlement.deleteMany({ where: { id: { in: settlementIds } } });
  }
  if (idempotencyKey) {
    await redis.del(`idempotency:bulk:${idempotencyKey}`);
  }
}

export function computeSettlementPayloadHash(fields: SettlementPayloadFields): string {
  const amount = new BigNumber(fields.amount);
  const canonical = JSON.stringify([
    fields.merchantId,
    amount.isFinite() ? amount.toFixed() : fields.amount,
    fields.asset,
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Derives the payload hash from a persisted settlement. Used when the stored
 * hash is unavailable (Redis down or key evicted), so a replay can still be
 * verified against what was actually created.
 */
export function settlementPayloadHash(settlement: {
  merchantId: string;
  grossAmount: string;
  asset: string;
}): string {
  return computeSettlementPayloadHash({
    merchantId: settlement.merchantId,
    amount: settlement.grossAmount,
    asset: settlement.asset,
  });
}
