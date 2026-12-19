-- #1263: production-launch schema fixes.
--
-- 1. idempotencyKey (Payment, Settlement) moves from a bare global @unique
--    to a composite [merchantId, idempotencyKey] @@unique — a global unique
--    let two different merchants collide on the same client-chosen key
--    string.
-- 2. Payment.amount widens from Decimal(18,6) to Decimal(19,7) — 6 decimal
--    places truncated 7-decimal XLM/USDC stroop amounts.
-- 3. Settlement gains txHash/processingStartedAt for on-chain reconciliation
--    and stuck-in-flight detection.
-- 4. IndexedEventWebhookDelivery gains real FKs to IndexedEvent and
--    WebhookSubscription (previously plain, unenforced string columns).
--    Nullable + ON DELETE SET NULL so cleanup/deletion preserves this
--    delivery's own audit history (it already snapshots `event`/`url`
--    independently) instead of either blocking the delete/cleanup or
--    leaving a silently dangling reference. Orphaned references that
--    already exist (possible on a populated database, since there was no
--    FK before) are nulled out before the constraint is added so the
--    migration does not fail on existing data.
-- 5. IndexerCursor is a new table — no existing data to migrate.

-- ─── Payment ────────────────────────────────────────────────────────────

-- DropIndex
DROP INDEX "Payment_idempotencyKey_key";

-- AlterTable
ALTER TABLE "Payment" ALTER COLUMN "amount" SET DATA TYPE DECIMAL(19,7);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_merchantId_idempotencyKey_key" ON "Payment"("merchantId", "idempotencyKey");

-- ─── Settlement ─────────────────────────────────────────────────────────

-- DropIndex
DROP INDEX "Settlement_idempotencyKey_key";

-- AlterTable
ALTER TABLE "Settlement" ADD COLUMN "txHash" TEXT;
ALTER TABLE "Settlement" ADD COLUMN "processingStartedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Settlement_merchantId_idempotencyKey_key" ON "Settlement"("merchantId", "idempotencyKey");
CREATE INDEX "Settlement_txHash_idx" ON "Settlement"("txHash");

-- ─── IndexedEventWebhookDelivery FKs ────────────────────────────────────

-- AlterTable
ALTER TABLE "IndexedEventWebhookDelivery" ALTER COLUMN "indexedEventId" DROP NOT NULL;
ALTER TABLE "IndexedEventWebhookDelivery" ALTER COLUMN "subscriptionId" DROP NOT NULL;

-- Backfill: null out references to rows that no longer exist, so the FK
-- below can be added without failing on an already-populated database.
UPDATE "IndexedEventWebhookDelivery" d
SET "indexedEventId" = NULL
WHERE d."indexedEventId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "IndexedEvent" e WHERE e."id" = d."indexedEventId");

UPDATE "IndexedEventWebhookDelivery" d
SET "subscriptionId" = NULL
WHERE d."subscriptionId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "WebhookSubscription" s WHERE s."id" = d."subscriptionId");

-- AddForeignKey
ALTER TABLE "IndexedEventWebhookDelivery" ADD CONSTRAINT "IndexedEventWebhookDelivery_indexedEventId_fkey" FOREIGN KEY ("indexedEventId") REFERENCES "IndexedEvent"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "IndexedEventWebhookDelivery" ADD CONSTRAINT "IndexedEventWebhookDelivery_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "WebhookSubscription"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ─── IndexerCursor ──────────────────────────────────────────────────────

-- CreateTable
CREATE TABLE "IndexerCursor" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "lastLedger" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IndexerCursor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IndexerCursor_contractId_key" ON "IndexerCursor"("contractId");
