-- #1263 — Stellar Wave schema fixes.
--
-- Scope idempotency-key uniqueness to each merchant, add Webhook foreign keys,
-- add the IndexerCursor table, and add Settlement.processingStartedAt / txHash.

-- ── Idempotency key: per-merchant uniqueness ────────────────────────────────
DROP INDEX IF EXISTS "Payment_idempotencyKey_key";
DROP INDEX IF EXISTS "Settlement_idempotencyKey_key";

CREATE UNIQUE INDEX "Payment_merchantId_idempotencyKey_key" ON "Payment"("merchantId", "idempotencyKey");
CREATE UNIQUE INDEX "Settlement_merchantId_idempotencyKey_key" ON "Settlement"("merchantId", "idempotencyKey");

-- ── Settlement on-chain metadata ────────────────────────────────────────────
ALTER TABLE "Settlement" ADD COLUMN "processingStartedAt" TIMESTAMP(3);
ALTER TABLE "Settlement" ADD COLUMN "txHash" TEXT;

-- ── Indexer progress cursor ─────────────────────────────────────────────────
CREATE TABLE "IndexerCursor" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "lastLedger" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IndexerCursor_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IndexerCursor_contractId_key" ON "IndexerCursor"("contractId");

-- ── Webhook foreign keys ────────────────────────────────────────────────────
ALTER TABLE "WebhookSubscription" ADD CONSTRAINT "WebhookSubscription_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "IndexedEventWebhookDelivery" ADD CONSTRAINT "IndexedEventWebhookDelivery_indexedEventId_fkey" FOREIGN KEY ("indexedEventId") REFERENCES "IndexedEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "IndexedEventWebhookDelivery" ADD CONSTRAINT "IndexedEventWebhookDelivery_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "WebhookSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;
