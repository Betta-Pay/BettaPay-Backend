-- #1248: persist the last ledger the poll loop actually scanned up to, so a
-- restart after a quiet range (zero matching events) resumes from where it
-- left off instead of rescanning from MAX(ledger) in "IndexedEvent".

CREATE TABLE IF NOT EXISTS "IndexerCursor" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'singleton',
  "lastScannedLedger" INTEGER NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
