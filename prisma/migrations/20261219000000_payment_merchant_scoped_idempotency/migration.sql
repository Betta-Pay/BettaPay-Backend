-- Scope payment idempotency keys to a merchant and retain the request fingerprint.
DROP INDEX IF EXISTS "Payment_idempotencyKey_key";

ALTER TABLE "Payment"
ADD COLUMN "idempotencyPayloadHash" TEXT;

CREATE UNIQUE INDEX "Payment_merchantId_idempotencyKey_key"
ON "Payment"("merchantId", "idempotencyKey");
