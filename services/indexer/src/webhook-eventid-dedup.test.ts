/**
 * Issue #1261 — the indexer must pass eventId on every webhook dispatch so
 * createWebhookWorker's in-flight/sent dedup actually engages. Covers both
 * dispatch paths: the primary dispatchPendingWebhookDeliveries path, and
 * dead-letter replay.
 */

process.env.NODE_ENV = 'test';
process.env.METRICS_PORT = '0';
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

const { dispatchPendingWebhookDeliveries, dlqQueue, fastify, prisma, webhookQueue } =
  await import('./index.js');

const AUTH_HEADERS = { 'x-service-token': 'test-service-secret-value' };

test('#1261: dispatchPendingWebhookDeliveries sets eventId to the delivery row id', async (t) => {
  const rows = [
    {
      id: 'del_eventid_1',
      url: 'https://merchant.example/hook',
      event: { id: 'evt_1', type: 'PaymentCompleted' },
      signingSecret: null,
      subscriptionId: 'sub_1',
      headers: null,
      status: 'pending',
      processedAt: null,
      createdAt: new Date(),
    },
    {
      id: 'del_eventid_2',
      url: 'https://merchant.example/hook2',
      event: { id: 'evt_1', type: 'PaymentCompleted' }, // same underlying event, different subscriber
      signingSecret: null,
      subscriptionId: 'sub_2',
      headers: null,
      status: 'pending',
      processedAt: null,
      createdAt: new Date(),
    },
  ];

  const store = {
    findMany: async () => rows.filter((r) => r.status === 'pending'),
    updateMany: async ({ where }: any) => {
      const row = rows.find((r) => r.id === where.id && r.status === where.status);
      if (!row) return { count: 0 };
      row.status = 'processed';
      return { count: 1 };
    },
  };

  const enqueued: Array<Record<string, unknown>> = [];
  await dispatchPendingWebhookDeliveries({
    store,
    queue: {
      add: async (_name: string, data: Record<string, unknown>) => {
        enqueued.push(data);
        return {} as any;
      },
    },
    decrypt: (v: string) => v,
    log: { warn: () => {} },
  });

  t.equal(enqueued.length, 2, 'both pending deliveries were dispatched');
  t.equal(enqueued[0]?.eventId, 'del_eventid_1', 'eventId is the delivery row id, not the underlying event id');
  t.equal(enqueued[1]?.eventId, 'del_eventid_2', 'eventId is the delivery row id, not the underlying event id');
  t.notEqual(
    enqueued[0]?.eventId,
    enqueued[1]?.eventId,
    'two independent subscriber deliveries for the same underlying event get distinct eventIds, so they never dedupe against each other',
  );
});

test('#1261: DLQ replay preserves the original eventId so the replay still dedupes', async (t) => {
  await fastify.ready();
  const originalGetJob = dlqQueue.getJob;
  const originalQueueAdd = webhookQueue.add;
  const originalFindFirst = prisma.webhookSubscription.findFirst;

  dlqQueue.getJob = (async (id: string) => ({
    id,
    data: {
      url: 'https://merchant.example/hook',
      event: { id: 'evt_replay_1' },
      eventId: 'del_original_42',
      originalJobId: 'job_999',
    },
    remove: async () => {},
  })) as any;
  prisma.webhookSubscription.findFirst = (async () => null) as any;

  let replayed: Record<string, unknown> | undefined;
  webhookQueue.add = (async (_name: string, data: Record<string, unknown>) => {
    replayed = data;
    return { id: 'replayed_1' } as any;
  }) as any;

  try {
    const res = await fastify.inject({
      method: 'POST',
      url: '/api/admin/webhooks/dead-letter/dlq_1/replay',
      headers: AUTH_HEADERS,
    });
    t.equal(res.statusCode, 200, 'replay succeeds');
    t.equal(replayed?.eventId, 'del_original_42', 'the original eventId is forwarded, not a newly-generated one');
  } finally {
    dlqQueue.getJob = originalGetJob;
    webhookQueue.add = originalQueueAdd;
    prisma.webhookSubscription.findFirst = originalFindFirst;
  }
  t.end();
});

test('#1261: DLQ replay falls back to originalJobId when no eventId was archived (legacy entry)', async (t) => {
  await fastify.ready();
  const originalGetJob = dlqQueue.getJob;
  const originalQueueAdd = webhookQueue.add;
  const originalFindFirst = prisma.webhookSubscription.findFirst;

  dlqQueue.getJob = (async (id: string) => ({
    id,
    data: {
      url: 'https://merchant.example/hook',
      event: { id: 'evt_legacy_1' },
      originalJobId: 'job_legacy_1',
      // no eventId -- this entry was archived before #1261
    },
    remove: async () => {},
  })) as any;
  prisma.webhookSubscription.findFirst = (async () => null) as any;

  let replayed: Record<string, unknown> | undefined;
  webhookQueue.add = (async (_name: string, data: Record<string, unknown>) => {
    replayed = data;
    return { id: 'replayed_2' } as any;
  }) as any;

  try {
    const res = await fastify.inject({
      method: 'POST',
      url: '/api/admin/webhooks/dead-letter/dlq_2/replay',
      headers: AUTH_HEADERS,
    });
    t.equal(res.statusCode, 200);
    t.equal(replayed?.eventId, 'job_legacy_1', 'falls back to originalJobId when no eventId was ever archived');
  } finally {
    dlqQueue.getJob = originalGetJob;
    webhookQueue.add = originalQueueAdd;
    prisma.webhookSubscription.findFirst = originalFindFirst;
  }
  t.end();
});

test('#1261: DLQ replay falls back to the DLQ entry id when neither eventId nor originalJobId exist', async (t) => {
  await fastify.ready();
  const originalGetJob = dlqQueue.getJob;
  const originalQueueAdd = webhookQueue.add;
  const originalFindFirst = prisma.webhookSubscription.findFirst;

  dlqQueue.getJob = (async (id: string) => ({
    id,
    data: {
      url: 'https://merchant.example/hook',
      event: { id: 'evt_bare_1' },
    },
    remove: async () => {},
  })) as any;
  prisma.webhookSubscription.findFirst = (async () => null) as any;

  let replayed: Record<string, unknown> | undefined;
  webhookQueue.add = (async (_name: string, data: Record<string, unknown>) => {
    replayed = data;
    return { id: 'replayed_3' } as any;
  }) as any;

  try {
    const res = await fastify.inject({
      method: 'POST',
      url: '/api/admin/webhooks/dead-letter/dlq_bare_3/replay',
      headers: AUTH_HEADERS,
    });
    t.equal(res.statusCode, 200);
    t.equal(replayed?.eventId, 'dlq_bare_3', 'falls back to the DLQ entry id as the last resort, never leaving eventId unset');
  } finally {
    dlqQueue.getJob = originalGetJob;
    webhookQueue.add = originalQueueAdd;
    prisma.webhookSubscription.findFirst = originalFindFirst;
  }
  t.end();
});

test.onFinish(() => {
  process.exit(process.exitCode ?? 0);
});
