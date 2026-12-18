/**
 * cleanup.test.ts
 *
 * Tests for DB-level event retention cleanup.  The refactor removed the
 * in-memory `events[]` array entirely; all cleanup now runs through
 * `prisma.indexedEvent.deleteMany`.
 *
 * Testing strategy
 * ────────────────
 * 1. Pure unit tests against `buildCleanupWhere` — zero I/O, verify the
 *    Prisma `where` clause shape and cutoff arithmetic.
 * 2. Integration-style tests for `cleanupOldEvents` / `runCleanupJob` that
 *    confirm the async contract and the scheduler control flow (start/stop).
 *    These import the live module but deliberately set `EVENT_RETENTION_DAYS = 0`
 *    so `deleteMany` is never reached, making them safe without a real DB.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'a'.repeat(32);
process.env.DATABASE_URL = 'postgresql://localhost:5432/db';
process.env.SETTLEMENT_CONTRACT_ID = 'CDLZFC3SYXDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO';
process.env.GOVERNANCE_CONTRACT_ID = 'CBJDHFU7XYDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO';
process.env.ADMIN_ADDRESS = 'GBJDHFU7XYDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO';
process.env.INTER_SERVICE_SECRET = 'test-secret-that-is-at-least-16-chars';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.ADMIN_SECRET = 'test-admin-secret';
process.env.FIELD_ENCRYPTION_KEY = 'b'.repeat(32);

import test from 'tape';

const {
  env,
  buildCleanupWhere,
  cleanupOldEvents,
  deleteOrphanedWebhookDeliveriesFor,
  WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE,
  runCleanupJob,
  startCleanupScheduler,
  stopCleanupScheduler,
  flushIndexedEvents,
  FLUSH_BATCH_SIZE,
  cacheState,
  fastify,
  prisma,
} = await import('./index.js');

// ── Part 1: buildCleanupWhere (pure, no I/O) ──────────────────────────────────

test('buildCleanupWhere — returns null when retention is disabled (0)', (t) => {
  const result = buildCleanupWhere(0, new Date());
  t.equal(result, null, 'should return null when retentionDays = 0');
  t.end();
});

test('buildCleanupWhere — returns null for negative retention days', (t) => {
  const result = buildCleanupWhere(-1, new Date());
  t.equal(result, null, 'should return null for negative retentionDays');
  t.end();
});

test('buildCleanupWhere — returns null for NaN and non-finite retention days (#1065)', (t) => {
  t.equal(buildCleanupWhere(Number.NaN, new Date()), null, 'should return null for NaN');
  t.equal(buildCleanupWhere(Number.POSITIVE_INFINITY, new Date()), null, 'should return null for Infinity');
  t.equal(buildCleanupWhere(Number.NEGATIVE_INFINITY, new Date()), null, 'should return null for -Infinity');
  t.end();
});

test('buildCleanupWhere — produces a where clause with the correct cutoff for 5 days', (t) => {
  const now = new Date('2025-06-10T12:00:00Z');
  const result = buildCleanupWhere(5, now);

  t.ok(result !== null, 'should return a where clause');
  t.ok(result!.indexedAt, 'where clause has indexedAt key');

  const lt = result!.indexedAt.lt;
  t.ok(lt instanceof Date, 'cutoff is a Date');

  const expectedMs = new Date('2025-06-05T12:00:00Z').getTime();
  t.equal(lt.getTime(), expectedMs, 'cutoff is exactly 5 days before "now"');
  t.end();
});

test('buildCleanupWhere — correct cutoff for retention = 1', (t) => {
  const now = new Date('2025-01-08T00:00:00Z');
  const result = buildCleanupWhere(1, now);
  t.ok(result, 'returns a where clause');
  t.equal(
    result!.indexedAt.lt.toISOString(),
    '2025-01-07T00:00:00.000Z',
    'cutoff is exactly 1 day before "now"',
  );
  t.end();
});

test('buildCleanupWhere — events AT the cutoff boundary are NOT deleted (cutoff is exclusive)', (t) => {
  // Prisma's `lt` is strictly less-than, so events exactly at the cutoff
  // timestamp are kept. Verify the operator used is `lt`, not `lte`.
  const now = new Date('2025-06-10T12:00:00Z');
  const result = buildCleanupWhere(5, now);
  t.ok(result, 'where clause present');
  // The key must be "lt" (strictly less than), not "lte"
  t.ok('lt' in result!.indexedAt, 'uses lt (strictly less than) for cutoff');
  t.notOk('lte' in result!.indexedAt, 'does not use lte');
  t.end();
});

test('buildCleanupWhere — larger retention period produces an older cutoff', (t) => {
  const now = new Date('2025-06-10T12:00:00Z');
  const r30 = buildCleanupWhere(30, now);
  const r7 = buildCleanupWhere(7, now);
  t.ok(r30 && r7, 'both return where clauses');
  t.ok(r30!.indexedAt.lt < r7!.indexedAt.lt, '30-day cutoff is earlier than 7-day cutoff');
  t.end();
});

// ── Part 2: cleanupOldEvents — async contract (no real DB needed when retention = 0) ──

test('cleanupOldEvents — returns 0 without touching the DB when EVENT_RETENTION_DAYS = 0', async (t) => {
  env.EVENT_RETENTION_DAYS = 0;
  // No DB connection needed — the function returns early before calling Prisma.
  const deleted = await cleanupOldEvents();
  t.equal(deleted, 0, 'should resolve to 0');
  t.end();
});

test('cleanupOldEvents — returns a number (Promise<number>)', async (t) => {
  env.EVENT_RETENTION_DAYS = 0;
  const result = cleanupOldEvents();
  t.ok(result instanceof Promise, 'should return a Promise');
  const value = await result;
  t.equal(typeof value, 'number', 'resolved value is a number');
  t.end();
});

// ── Part 3: runCleanupJob — logging and error safety ─────────────────────────

test('runCleanupJob — does not throw when EVENT_RETENTION_DAYS = 0', async (t) => {
  env.EVENT_RETENTION_DAYS = 0;
  let threw = false;
  try {
    await runCleanupJob();
  } catch {
    threw = true;
  }
  t.notOk(threw, 'runCleanupJob should never propagate exceptions');
  t.end();
});

test('runCleanupJob — logs success with correct shape when retention = 0 (0 deletes)', async (t) => {
  env.EVENT_RETENTION_DAYS = 0;

  const originalInfo = (fastify.log as any).info;
  let capturedPayload: any = null;
  let capturedMsg = '';

  (fastify.log as any).info = (payload: any, msg?: string) => {
    if (payload?.status === 'success' && 'retentionDays' in payload) {
      capturedPayload = payload;
      capturedMsg = msg ?? '';
    }
  };

  try {
    await runCleanupJob();
    t.ok(capturedPayload, 'should log a structured payload');
    t.equal(capturedPayload.retentionDays, 0, 'retentionDays matches env value');
    t.equal(capturedPayload.deletedCount, 0, 'deletedCount is 0 when retention disabled');
    t.equal(capturedPayload.status, 'success', 'status is "success"');
    t.ok(capturedMsg.includes('Event retention cleanup completed'), 'log message is correct');
  } finally {
    (fastify.log as any).info = originalInfo;
  }
  t.end();
});

test('runCleanupJob — returns a Promise (is async)', (t) => {
  env.EVENT_RETENTION_DAYS = 0;
  const result = runCleanupJob();
  t.ok(result instanceof Promise, 'runCleanupJob returns a Promise');
  result.then(() => t.end()).catch(() => t.end());
});

// ── Part 4: scheduler — start/stop without a real DB ─────────────────────────

test('stopCleanupScheduler — is safe to call when no scheduler is running', (t) => {
  // Should not throw even if called before startCleanupScheduler
  let threw = false;
  try {
    stopCleanupScheduler();
  } catch {
    threw = true;
  }
  t.notOk(threw, 'stopCleanupScheduler is a no-op when scheduler is not running');
  t.end();
});

test('startCleanupScheduler — does not start an interval when EVENT_RETENTION_DAYS = 0', (t) => {
  env.EVENT_RETENTION_DAYS = 0;
  // If this incorrectly starts an interval it would fire runCleanupJob
  // repeatedly and potentially cause timeout issues; safe here because
  // runCleanupJob short-circuits when retentionDays <= 0.
  startCleanupScheduler();
  stopCleanupScheduler(); // cleanup regardless
  t.pass('startCleanupScheduler with retention=0 does not throw');
  t.end();
});

test('startCleanupScheduler / stopCleanupScheduler — round-trip is safe', (t) => {
  env.EVENT_RETENTION_DAYS = 0;
  // Even with retention disabled, start/stop should not throw.
  startCleanupScheduler();
  stopCleanupScheduler();
  // Call stop a second time to verify idempotency.
  stopCleanupScheduler();
  t.pass('start→stop→stop round-trip completes without error');
  t.end();
});

// ── Part 5: dry-run cleanup (#346) ────────────────────────────────────────────

test('cleanupOldEvents — dry-run returns zero result when retention is disabled', async (t) => {
  env.EVENT_RETENTION_DAYS = 0;
  const result = await cleanupOldEvents(true) as any;
  t.equal(result.wouldDelete, 0, 'wouldDelete is 0');
  t.equal(result.totalSizeBytes, 0, 'totalSizeBytes is 0');
  t.equal(result.retentionDays, 0, 'retentionDays is 0');
  t.equal(result.oldestEventDate, '', 'oldestEventDate is empty string');
  t.end();
});

test('cleanupOldEvents — dry-run with mocked data returns correct count and size', async (t) => {
  env.EVENT_RETENTION_DAYS = 30;

  const origCount = prisma.indexedEvent.count.bind(prisma.indexedEvent);
  const origFindFirst = prisma.indexedEvent.findFirst.bind(prisma.indexedEvent);
  const origQueryRaw = prisma.$queryRaw.bind(prisma);

  prisma.indexedEvent.count = (async () => 5) as any;
  prisma.indexedEvent.findFirst = (async () => ({ indexedAt: new Date('2025-01-01T00:00:00Z') })) as any;
  // #1247: the dry-run size query is now `$queryRaw` (tagged template), not
  // `$queryRawUnsafe` -- mock the method the real code actually calls now.
  prisma.$queryRaw = (async () => [{ total_bytes: 1000n }]) as any;

  try {
    const result = await cleanupOldEvents(true) as any;
    t.equal(result.wouldDelete, 5, 'wouldDelete matches mock count');
    t.equal(result.totalSizeBytes, 1000, 'totalSizeBytes matches mock size');
    t.equal(result.retentionDays, 30, 'retentionDays matches env value');
    t.equal(result.oldestEventDate, '2025-01-01T00:00:00.000Z', 'oldestEventDate is set correctly');
  } finally {
    prisma.indexedEvent.count = origCount;
    prisma.indexedEvent.findFirst = origFindFirst;
    prisma.$queryRaw = origQueryRaw;
  }
  t.end();
});

test('cleanupOldEvents — no old events dry-run returns wouldDelete=0 with mocked data', async (t) => {
  env.EVENT_RETENTION_DAYS = 30;

  const origCount = prisma.indexedEvent.count.bind(prisma.indexedEvent);
  const origFindFirst = prisma.indexedEvent.findFirst.bind(prisma.indexedEvent);
  const origQueryRaw = prisma.$queryRaw.bind(prisma);

  prisma.indexedEvent.count = (async () => 0) as any;
  prisma.indexedEvent.findFirst = (async () => null) as any;
  prisma.$queryRaw = (async () => [{ total_bytes: 0n }]) as any;

  try {
    const result = await cleanupOldEvents(true) as any;
    t.equal(result.wouldDelete, 0, 'wouldDelete is 0 when no events match');
    t.equal(result.totalSizeBytes, 0, 'totalSizeBytes is 0 when no events match');
  } finally {
    prisma.indexedEvent.count = origCount;
    prisma.indexedEvent.findFirst = origFindFirst;
    prisma.$queryRaw = origQueryRaw;
  }
  t.end();
});

test('cleanupOldEvents — skips entries with active webhook jobs', async (t) => {
  env.EVENT_RETENTION_DAYS = 30;

  const { webhookQueue } = await import('./index.js');
  const origGetJobs = webhookQueue.getJobs.bind(webhookQueue);
  const origDeleteMany = prisma.indexedEvent.deleteMany.bind(prisma.indexedEvent);
  const origFindMany = prisma.indexedEvent.findMany.bind(prisma.indexedEvent);
  const origDeliveryDeleteMany = prisma.indexedEventWebhookDelivery.deleteMany.bind(
    prisma.indexedEventWebhookDelivery,
  );

  webhookQueue.getJobs = (async () => [
    { data: { event: { id: 'evt_123' } } },
    { data: { event: { id: 'evt_456' } } },
  ]) as any;

  // #1246 — deleteOrphanedWebhookDeliveriesFor's own findMany/deleteMany calls.
  prisma.indexedEvent.findMany = (async () => []) as any;
  prisma.indexedEventWebhookDelivery.deleteMany = (async () => ({ count: 0 })) as any;

  let capturedWhere: any = null;
  prisma.indexedEvent.deleteMany = (async (args: any) => {
    capturedWhere = args.where;
    return { count: 2 };
  }) as any;

  // #1247: the real delete path now acquires a Redis leader lock; inject a
  // fake client that always grants it rather than touching real Redis.
  const fakeLockRedis = {
    set: async () => 'OK' as const,
    eval: async () => 1,
  };

  try {
    const deletedCount = await cleanupOldEvents(false, fakeLockRedis);
    t.equal(deletedCount, 2, 'returns count from deleteMany');
    t.ok(capturedWhere, 'captured where clause');
    t.deepEqual(capturedWhere.id, { notIn: ['evt_123', 'evt_456'] }, 'excludes active event IDs');
  } finally {
    webhookQueue.getJobs = origGetJobs;
    prisma.indexedEvent.findMany = origFindMany;
    prisma.indexedEventWebhookDelivery.deleteMany = origDeliveryDeleteMany;
    prisma.indexedEvent.deleteMany = origDeleteMany;
  }
  t.end();
});

// ── Part 5b: deleteOrphanedWebhookDeliveriesFor (#1246) ───────────────────────
// IndexedEventWebhookDelivery.indexedEventId has no FK/cascade to
// IndexedEvent, so cleanupOldEvents must delete matching delivery rows
// itself, in batches, before the events themselves are deleted.

test('deleteOrphanedWebhookDeliveriesFor — deletes matching delivery rows across more than one page', async (t) => {
  const origFindMany = prisma.indexedEvent.findMany.bind(prisma.indexedEvent);
  const origDeliveryDeleteMany = prisma.indexedEventWebhookDelivery.deleteMany.bind(
    prisma.indexedEventWebhookDelivery,
  );

  // One full page at the real batch size, plus one short page, so the loop
  // genuinely pages twice before stopping.
  const allIds = Array.from(
    { length: WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE + 3 },
    (_, i) => `evt_${i}`,
  );
  const findManyCalls: any[] = [];
  prisma.indexedEvent.findMany = (async (args: any) => {
    findManyCalls.push(args);
    const { skip = 0, take } = args;
    return allIds.slice(skip, skip + take).map((id) => ({ id }));
  }) as any;

  const deleteManyCalls: any[] = [];
  prisma.indexedEventWebhookDelivery.deleteMany = (async (args: any) => {
    deleteManyCalls.push(args.where);
    return { count: args.where.indexedEventId.in.length };
  }) as any;

  try {
    const total = await deleteOrphanedWebhookDeliveriesFor({ indexedAt: { lt: new Date() } });
    t.equal(
      total,
      WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE + 3,
      'deletes every matching delivery row across all pages',
    );
    t.equal(findManyCalls.length, 2, 'stops paging once a page is shorter than the batch size');
    t.deepEqual(
      deleteManyCalls.flatMap((w) => w.indexedEventId.in),
      allIds,
      'deletes delivery rows for every page, in order',
    );
  } finally {
    prisma.indexedEvent.findMany = origFindMany;
    prisma.indexedEventWebhookDelivery.deleteMany = origDeliveryDeleteMany;
  }
  t.end();
});

test('deleteOrphanedWebhookDeliveriesFor — is a no-op when nothing matches', async (t) => {
  const origFindMany = prisma.indexedEvent.findMany.bind(prisma.indexedEvent);
  const origDeliveryDeleteMany = prisma.indexedEventWebhookDelivery.deleteMany.bind(
    prisma.indexedEventWebhookDelivery,
  );

  prisma.indexedEvent.findMany = (async () => []) as any;
  let deliveryDeleteManyCalled = false;
  prisma.indexedEventWebhookDelivery.deleteMany = (async () => {
    deliveryDeleteManyCalled = true;
    return { count: 0 };
  }) as any;

  try {
    const total = await deleteOrphanedWebhookDeliveriesFor({ indexedAt: { lt: new Date() } });
    t.equal(total, 0);
    t.equal(deliveryDeleteManyCalled, false, 'never calls deleteMany with an empty id list');
  } finally {
    prisma.indexedEvent.findMany = origFindMany;
    prisma.indexedEventWebhookDelivery.deleteMany = origDeliveryDeleteMany;
  }
  t.end();
});

test('cleanupOldEvents — deletes orphaned webhook deliveries before deleting the events', async (t) => {
  env.EVENT_RETENTION_DAYS = 30;
  const { webhookQueue } = await import('./index.js');
  const origGetJobs = webhookQueue.getJobs.bind(webhookQueue);
  const origFindMany = prisma.indexedEvent.findMany.bind(prisma.indexedEvent);
  const origDeliveryDeleteMany = prisma.indexedEventWebhookDelivery.deleteMany.bind(
    prisma.indexedEventWebhookDelivery,
  );
  const origDeleteMany = prisma.indexedEvent.deleteMany.bind(prisma.indexedEvent);

  webhookQueue.getJobs = (async () => []) as any;

  const callOrder: string[] = [];
  prisma.indexedEvent.findMany = (async ({ skip = 0 }: any) => {
    callOrder.push('findMany');
    return skip === 0 ? [{ id: 'evt_1' }] : [];
  }) as any;
  prisma.indexedEventWebhookDelivery.deleteMany = (async (args: any) => {
    callOrder.push('deliveryDeleteMany');
    t.deepEqual(args.where, { indexedEventId: { in: ['evt_1'] } });
    return { count: 1 };
  }) as any;
  prisma.indexedEvent.deleteMany = (async () => {
    callOrder.push('eventDeleteMany');
    return { count: 1 };
  }) as any;

  try {
    await cleanupOldEvents(false);
    t.deepEqual(
      callOrder,
      ['findMany', 'deliveryDeleteMany', 'eventDeleteMany'],
      'deletes delivery rows before the events that would otherwise leave them orphaned',
    );
  } finally {
    webhookQueue.getJobs = origGetJobs;
    prisma.indexedEvent.findMany = origFindMany;
    prisma.indexedEventWebhookDelivery.deleteMany = origDeliveryDeleteMany;
    prisma.indexedEvent.deleteMany = origDeleteMany;
  }
  t.end();
});

// ── #1247: cleanup distributed lock ────────────────────────────────────────

test('cleanupOldEvents — skips the delete when another replica holds the cleanup lock', async (t) => {
  env.EVENT_RETENTION_DAYS = 30;

  const origDeleteMany = prisma.indexedEvent.deleteMany.bind(prisma.indexedEvent);
  let deleteManyCalled = false;
  prisma.indexedEvent.deleteMany = (async () => {
    deleteManyCalled = true;
    return { count: 0 };
  }) as any;

  // Simulates another replica already holding the lock: SET NX never grants it.
  const lockHeldElsewhere = {
    set: async () => null,
    eval: async () => 0,
  };

  try {
    const deletedCount = await cleanupOldEvents(false, lockHeldElsewhere);
    t.equal(deletedCount, 0, 'returns 0 rather than racing another replica');
    t.equal(deleteManyCalled, false, 'deleteMany is never reached without the lock');
  } finally {
    prisma.indexedEvent.deleteMany = origDeleteMany;
  }
  t.end();
});

test('cleanupOldEvents — releases the lock even when deleteMany throws', async (t) => {
  env.EVENT_RETENTION_DAYS = 30;

  const { webhookQueue } = await import('./index.js');
  const origGetJobs = webhookQueue.getJobs.bind(webhookQueue);
  const origDeleteMany = prisma.indexedEvent.deleteMany.bind(prisma.indexedEvent);
  webhookQueue.getJobs = (async () => []) as any;
  prisma.indexedEvent.deleteMany = (async () => {
    throw new Error('connection reset');
  }) as any;

  let evalCalled = false;
  const trackingRedis = {
    set: async () => 'OK' as const,
    eval: async () => {
      evalCalled = true;
      return 1;
    },
  };

  try {
    try {
      await cleanupOldEvents(false, trackingRedis);
      t.fail('deleteMany failure must propagate');
    } catch (err: any) {
      t.equal(err.message, 'connection reset', 'propagates the real deleteMany failure');
    }
    t.equal(evalCalled, true, 'the lock release script still runs in the finally block');
  } finally {
    webhookQueue.getJobs = origGetJobs;
    prisma.indexedEvent.deleteMany = origDeleteMany;
  }
  t.end();
});

test('cleanupOldEvents — a lock-acquisition error degrades to skipping this cycle, not a crash', async (t) => {
  env.EVENT_RETENTION_DAYS = 30;

  const origDeleteMany = prisma.indexedEvent.deleteMany.bind(prisma.indexedEvent);
  let deleteManyCalled = false;
  prisma.indexedEvent.deleteMany = (async () => {
    deleteManyCalled = true;
    return { count: 0 };
  }) as any;

  const failingRedis = {
    set: async () => { throw new Error('ECONNREFUSED'); },
    eval: async () => 0,
  };

  try {
    const deletedCount = await cleanupOldEvents(false, failingRedis);
    t.equal(deletedCount, 0, 'a Redis outage degrades to "skip this cycle", not a thrown error');
    t.equal(deleteManyCalled, false);
  } finally {
    prisma.indexedEvent.deleteMany = origDeleteMany;
  }
  t.end();
});

// ── Part 6: flushIndexedEvents batch chunking (#1065) ─────────────────────────

test('flushIndexedEvents — chunks large event and delivery createMany calls safely (#1065)', async (t) => {
  const origEventCreateMany = prisma.indexedEvent.createMany.bind(prisma.indexedEvent);
  const origEventFindMany = prisma.indexedEvent.findMany.bind(prisma.indexedEvent);
  const deliveryStore = (prisma as any).indexedEventWebhookDelivery;
  const origDeliveryCreateMany = deliveryStore.createMany.bind(deliveryStore);
  const origCache = cacheState.subscriptions;

  const eventChunkSizes: number[] = [];
  const deliveryChunkSizes: number[] = [];
  const persistedIds = new Set<string>();

  prisma.indexedEvent.createMany = (async (args: any) => {
    eventChunkSizes.push(args.data.length);
    for (const row of args.data) {
      persistedIds.add(row.id);
    }
    return { count: args.data.length };
  }) as any;

  prisma.indexedEvent.findMany = (async (args: any) => {
    const ids: string[] = args.where.id.in;
    return ids.filter((id) => persistedIds.has(id)).map((id) => ({ id }));
  }) as any;

  deliveryStore.createMany = (async (args: any) => {
    deliveryChunkSizes.push(args.data.length);
    return { count: args.data.length };
  }) as any;

  // Populate subscription cache with 2 subscriptions so deliveries = 2 * events
  cacheState.subscriptions = {
    cachedAt: Date.now(),
    data: [
      { id: 'wh_1', url: 'https://example.com/1', signingSecret: null, headers: null } as any,
      { id: 'wh_2', url: 'https://example.com/2', signingSecret: null, headers: null } as any,
    ],
  };

  const totalEvents = FLUSH_BATCH_SIZE + 50;
  const rows = Array.from({ length: totalEvents }, (_, idx) => ({
    id: `evt_chunk_${idx}`,
    stellarId: `stellar_${idx}`,
    contractId: 'CDLZFC3SYXDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO',
    contractName: 'settlement',
    topics: ['PaymentCompleted'],
    type: 'PaymentCompleted',
    rawValue: 'AAAA',
    ledger: 1000 + idx,
    indexedAt: new Date(),
  }));

  try {
    const result = await flushIndexedEvents(rows);
    t.equal(result.inserted, totalEvents, 'reports all inserted events across chunks');
    t.equal(result.maxInsertedLedger, 1000 + totalEvents - 1, 'tracks max ledger across chunks');
    t.deepEqual(
      eventChunkSizes,
      [FLUSH_BATCH_SIZE, 50],
      'splits indexedEvent.createMany into safe chunks',
    );
    t.deepEqual(
      deliveryChunkSizes,
      [FLUSH_BATCH_SIZE, FLUSH_BATCH_SIZE, 100],
      'splits indexedEventWebhookDelivery.createMany into safe chunks',
    );
  } finally {
    prisma.indexedEvent.createMany = origEventCreateMany;
    prisma.indexedEvent.findMany = origEventFindMany;
    deliveryStore.createMany = origDeliveryCreateMany;
    cacheState.subscriptions = origCache;
  }
  t.end();
});
