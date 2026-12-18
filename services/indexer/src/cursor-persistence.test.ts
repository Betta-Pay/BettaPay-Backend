/**
 * Issue #1248 — persistScannedLedger persists the poll loop's scan
 * progress to the IndexerCursor table so a restart after a quiet ledger
 * range (zero matching events) resumes from where it left off.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'a'.repeat(32);
process.env.DATABASE_URL = 'postgresql://localhost:5432/db';
process.env.SETTLEMENT_CONTRACT_ID = 'CDLZFC3SYXDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO';
process.env.GOVERNANCE_CONTRACT_ID = 'CBJDHFU7XYDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO';
process.env.ADMIN_ADDRESS = 'GBJDHFU7XYDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO';
process.env.INTER_SERVICE_SECRET = 'test-service-secret-value';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.ADMIN_SECRET = 'test-admin-secret';
process.env.FIELD_ENCRYPTION_KEY = 'b'.repeat(32);

import test from 'tape';

const { persistScannedLedger, prisma } = await import('./index.js');

test('persistScannedLedger upserts the singleton row with the given ledger (#1248)', async (t) => {
  const originalUpsert = prisma.indexerCursor.upsert;
  let upsertArgs: any;
  prisma.indexerCursor.upsert = (async (args: any) => {
    upsertArgs = args;
    return { id: 'singleton', lastScannedLedger: args.create.lastScannedLedger } as any;
  }) as typeof prisma.indexerCursor.upsert;

  try {
    await persistScannedLedger(4800);

    t.deepEqual(upsertArgs.where, { id: 'singleton' }, 'always targets the singleton row');
    t.deepEqual(upsertArgs.create, { id: 'singleton', lastScannedLedger: 4800 }, 'creates the row on first persist');
    t.deepEqual(upsertArgs.update, { lastScannedLedger: 4800 }, 'updates the ledger on subsequent persists');
  } finally {
    prisma.indexerCursor.upsert = originalUpsert;
  }
  t.end();
});

test('persistScannedLedger degrades gracefully when the write fails (#1248)', async (t) => {
  const originalUpsert = prisma.indexerCursor.upsert;
  prisma.indexerCursor.upsert = (async () => {
    throw new Error('connection refused');
  }) as typeof prisma.indexerCursor.upsert;

  try {
    await persistScannedLedger(5000);
    t.pass('a failed persist does not throw -- the poll loop must keep running');
  } catch {
    t.fail('persistScannedLedger must not throw when the write fails');
  } finally {
    prisma.indexerCursor.upsert = originalUpsert;
  }
  t.end();
});

test('persistScannedLedger overwrites the previous value on repeated calls (#1248)', async (t) => {
  const originalUpsert = prisma.indexerCursor.upsert;
  const calls: number[] = [];
  prisma.indexerCursor.upsert = (async (args: any) => {
    calls.push(args.update.lastScannedLedger);
    return {} as any;
  }) as typeof prisma.indexerCursor.upsert;

  try {
    await persistScannedLedger(100);
    await persistScannedLedger(200);
    await persistScannedLedger(150); // a later cycle can legitimately persist a smaller tip after a reorg-safe recheck

    t.deepEqual(calls, [100, 200, 150], 'persists exactly what it is given, in call order');
  } finally {
    prisma.indexerCursor.upsert = originalUpsert;
  }
  t.end();
});

test('cleanup', async (t) => {
  await (await import('./index.js')).fastify.close();
  t.end();
  process.exit(0);
});
