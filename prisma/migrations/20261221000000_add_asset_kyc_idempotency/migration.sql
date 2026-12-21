CREATE TYPE "KycStatus" AS ENUM ('pending', 'verified', 'rejected');

ALTER TABLE "Merchant" ADD COLUMN "kycStatus" "KycStatus" NOT NULL DEFAULT 'pending';
ALTER TABLE "Payment" ADD COLUMN "idempotencyKey" TEXT;
CREATE UNIQUE INDEX "Payment_idempotencyKey_key" ON "Payment"("idempotencyKey");

CREATE TABLE "SupportedAsset" (
  "asset" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "requiresKyb" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupportedAsset_pkey" PRIMARY KEY ("asset")
);
