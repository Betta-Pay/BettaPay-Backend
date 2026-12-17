/**
 * Issue #1251 — shutdown drains workers/queues before disconnecting Prisma
 * and closing the pg pool, and stops the poll/memory timers so nothing can
 * schedule new DB work after teardown begins.
 *
 * Every resource `shutdown()` touches is mocked directly on the real
 * exported singletons (the same pattern other test files in this service
 * use for `prisma`), so this never opens a real Postgres/Redis connection.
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

const {
  shutdown,
  prisma,
  pool,
  replayQueue,
  replayWorker,
  webhookQueue,
  webhookWorker,
  webhookQueueEvents,
  dlqQueue,
  fastify,
} = await import('./index.js');

function withMockedExit<T>(run: () => Promise<T>): Promise<T> {
  const originalExit = process.exit;
  process.exit = (() => undefined) as never;
  return run().finally(() => {
    process.exit = originalExit;
  });
}

test('shutdown drains queues/workers before disconnecting prisma and closing the pg pool (#1251)', async (t) => {
  const calls: string[] = [];

  const originalDisconnect = prisma.$disconnect;
  const originalPoolEnd = pool.end;
  const originalReplayQueueClose = replayQueue.close;
  const originalReplayWorkerClose = replayWorker.close;
  const originalWebhookQueueClose = webhookQueue.close;
  const originalWebhookWorkerClose = webhookWorker.close;
  const originalWebhookQueueEventsClose = webhookQueueEvents.close;
  const originalDlqQueueClose = dlqQueue.close;
  const originalFastifyClose = fastify.close;

  prisma.$disconnect = async () => {
    calls.push('prisma.$disconnect');
  };
  pool.end = (async () => {
    calls.push('pool.end');
  }) as typeof pool.end;
  replayQueue.close = async () => {
    calls.push('replayQueue.close');
  };
  replayWorker.close = (async () => {
    calls.push('replayWorker.close');
  }) as typeof replayWorker.close;
  webhookQueue.close = async () => {
    calls.push('webhookQueue.close');
  };
  webhookWorker.close = (async () => {
    calls.push('webhookWorker.close');
  }) as typeof webhookWorker.close;
  webhookQueueEvents.close = async () => {
    calls.push('webhookQueueEvents.close');
  };
  dlqQueue.close = async () => {
    calls.push('dlqQueue.close');
  };
  fastify.close = (async () => {
    calls.push('fastify.close');
  }) as typeof fastify.close;

  try {
    await withMockedExit(() => shutdown('SIGTERM'));

    const disconnectIndex = calls.indexOf('prisma.$disconnect');
    const poolEndIndex = calls.indexOf('pool.end');
    const replayWorkerIndex = calls.indexOf('replayWorker.close');
    const webhookWorkerIndex = calls.indexOf('webhookWorker.close');

    t.ok(disconnectIndex >= 0, 'prisma.$disconnect was called');
    t.ok(poolEndIndex >= 0, 'pool.end was called');
    t.ok(replayWorkerIndex >= 0, 'replayWorker.close was called');
    t.ok(webhookWorkerIndex >= 0, 'webhookWorker.close was called');

    t.ok(
      replayWorkerIndex < disconnectIndex,
      'replay worker drains before prisma disconnects',
    );
    t.ok(
      webhookWorkerIndex < disconnectIndex,
      'webhook worker drains before prisma disconnects',
    );
    t.ok(
      disconnectIndex < poolEndIndex,
      'prisma disconnects before the underlying pg pool is closed',
    );
  } finally {
    prisma.$disconnect = originalDisconnect;
    pool.end = originalPoolEnd;
    replayQueue.close = originalReplayQueueClose;
    replayWorker.close = originalReplayWorkerClose;
    webhookQueue.close = originalWebhookQueueClose;
    webhookWorker.close = originalWebhookWorkerClose;
    webhookQueueEvents.close = originalWebhookQueueEventsClose;
    dlqQueue.close = originalDlqQueueClose;
    fastify.close = originalFastifyClose;
  }
  t.end();
});

test.onFinish(() => {
  process.exit(process.exitCode ?? 0);
});
