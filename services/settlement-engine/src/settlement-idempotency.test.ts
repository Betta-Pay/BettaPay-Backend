import test from 'tape';
import { fastify, prisma, settlementQueue, redis, closeTestResources } from './index.js';
import { buildSettlementIdempotencyKey, buildBulkIdempotencyKey } from './settlement-idempotency.js';
import { MOCK_MERCHANT_STANDARD } from './test-fixtures.js';

process.env.NODE_ENV = 'test';

const AUTH_TOKEN = process.env.INTER_SERVICE_SECRET || 'dev-inter-service-secret';
const AUTH_HEADER = { 'x-service-token': AUTH_TOKEN };

test('#1231: settlement idempotency keys are namespaced by merchantId', (t) => {
  const k1 = buildSettlementIdempotencyKey('mer_a', 'req-123');
  const k2 = buildSettlementIdempotencyKey('mer_b', 'req-123');
  t.notEqual(k1, k2, 'different merchants produce distinct single-settlement idempotency keys');

  const b1 = buildBulkIdempotencyKey('mer_a', 'bulk-123');
  const b2 = buildBulkIdempotencyKey('mer_b', 'bulk-123');
  t.notEqual(b1, b2, 'different merchants produce distinct bulk idempotency keys');
  t.end();
});

test('#1231: POST /api/settlements/bulk returns 422 when 0 items pass validation', async (t) => {
  const origFindUnique = prisma.merchant.findUnique;
  const origQueryRaw = prisma.$queryRaw;
  const origRedisSet = redis.set;
  const origRedisGet = redis.get;
  const origRedisDel = redis.del;
  const origTx = prisma.$transaction;
  let txCalled = false;

  try {
    prisma.merchant.findUnique = async () => MOCK_MERCHANT_STANDARD as any;
    prisma.$queryRaw = async () => [{ sum: null }];
    redis.set = async () => 'OK' as any;
    redis.get = async () => null as any;
    redis.del = async () => 1 as any;
    prisma.$transaction = async () => {
      txCalled = true;
      return [] as any;
    };

    const res = await fastify.inject({
      method: 'POST',
      url: '/api/settlements/bulk',
      headers: AUTH_HEADER,
      payload: {
        merchantId: MOCK_MERCHANT_STANDARD.id,
        settlements: [{ amount: '0', asset: 'USDC' }],
      },
    });

    t.equal(res.statusCode, 422, 'returns 422 when 0 valid items remain');
    t.equal(txCalled, false, 'does not write to DB when 0 valid items remain');
  } finally {
    prisma.merchant.findUnique = origFindUnique;
    prisma.$queryRaw = origQueryRaw;
    redis.set = origRedisSet;
    redis.get = origRedisGet;
    redis.del = origRedisDel;
    prisma.$transaction = origTx;
  }
  t.end();
});

test('#1231: POST /api/settlements/bulk compensates orphaned DB rows and returns 503 when addBulk fails', async (t) => {
  const origFindUnique = prisma.merchant.findUnique;
  const origQueryRaw = prisma.$queryRaw;
  const origRedisSet = redis.set;
  const origRedisGet = redis.get;
  const origRedisDel = redis.del;
  const origTx = prisma.$transaction;
  const origExecRaw = prisma.$executeRawUnsafe;
  const origCreate = prisma.settlement.create;
  const origDeleteMany = prisma.settlement.deleteMany;
  const origAddBulk = settlementQueue.addBulk;

  let deletedIds: string[] = [];

  try {
    prisma.merchant.findUnique = async () => MOCK_MERCHANT_STANDARD as any;
    prisma.$queryRaw = async () => [{ sum: null }];
    redis.set = async () => 'OK' as any;
    redis.get = async () => null as any;
    redis.del = async () => 1 as any;
    prisma.$transaction = async (cb: any) => cb(prisma);
    prisma.$executeRawUnsafe = async () => 0 as any;
    prisma.settlement.create = async (args: any) => args.data;
    prisma.settlement.deleteMany = async (args: any) => {
      deletedIds = args?.where?.id?.in ?? [];
      return { count: deletedIds.length } as any;
    };
    settlementQueue.addBulk = async () => {
      throw new Error('Redis queue unavailable');
    };

    const res = await fastify.inject({
      method: 'POST',
      url: '/api/settlements/bulk',
      headers: { ...AUTH_HEADER, 'idempotency-key': 'bulk-fail-key' },
      payload: {
        merchantId: MOCK_MERCHANT_STANDARD.id,
        settlements: [{ amount: '25.00', asset: 'USDC' }],
      },
    });

    t.equal(res.statusCode, 503, 'returns 503 when addBulk fails');
    t.equal(deletedIds.length, 1, 'compensates by deleting the orphaned DB settlement row');
  } finally {
    prisma.merchant.findUnique = origFindUnique;
    prisma.$queryRaw = origQueryRaw;
    redis.set = origRedisSet;
    redis.get = origRedisGet;
    redis.del = origRedisDel;
    prisma.$transaction = origTx;
    prisma.$executeRawUnsafe = origExecRaw;
    prisma.settlement.create = origCreate;
    prisma.settlement.deleteMany = origDeleteMany;
    settlementQueue.addBulk = origAddBulk;
  }
  t.end();
});

test.onFinish(() => {
  void closeTestResources();
});

