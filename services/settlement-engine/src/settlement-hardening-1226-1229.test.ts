import test from 'tape';
import { startSupersededCleanupScheduler } from './superseded-cleanup.js';
import { createDomainEventProcessor } from './domain-events-consumer.js';
import {
  getUtcDayStart,
  validateMerchantForSettlement,
  validateAndComputeSettlementItem,
} from './settlement-amounts.js';
import { fastify, fetchAllGatewaySettlements, closeTestResources } from './index.js';

process.env.NODE_ENV = 'test';

test('#1226: startSupersededCleanupScheduler periodically runs archiveSupersededChains and stops cleanly', async (t) => {
  let findManyCalls = 0;
  const mockPrisma = {
    settlement: {
      findMany: async () => {
        findManyCalls++;
        return [];
      },
      updateMany: async () => ({ count: 0 }),
    },
  } as any;

  const stop = startSupersededCleanupScheduler(mockPrisma, null, 25);
  await new Promise((resolve) => setTimeout(resolve, 90));
  await stop();

  const countAtStop = findManyCalls;
  t.ok(countAtStop >= 2, `scheduler ran periodically (${countAtStop} times)`);

  await new Promise((resolve) => setTimeout(resolve, 60));
  t.equal(findManyCalls, countAtStop, 'no further runs after stop()');
  t.end();
});

test('#1227: createDomainEventProcessor upserts payment.created into canonical Payment table', async (t) => {
  const upserts: any[] = [];
  const logs: string[] = [];
  const logger = {
    child: () => logger,
    info: (_obj: Record<string, unknown>, msg: string) => logs.push(msg),
    warn: (_obj: Record<string, unknown>, msg: string) => logs.push(msg),
    debug: (_obj: Record<string, unknown>, msg: string) => logs.push(msg),
  };

  const processor = createDomainEventProcessor(
    () => ({
      upsert: async (args) => {
        upserts.push(args);
        return args.create;
      },
    }),
    logger,
  );

  await processor({
    data: {
      type: 'payment.created',
      id: 'pay_1227',
      merchantId: 'mer_1',
      amount: 250.5,
      asset: 'USDC',
      traceId: 'trace-1',
    },
  } as any);

  t.equal(upserts.length, 1, 'upserted canonical Payment record');
  t.equal(upserts[0].where.id, 'pay_1227');
  t.equal(upserts[0].create.amount, '250.5');
  t.equal(upserts[0].create.status, 'initiated');
  t.end();
});

test('#1228: fetchAllGatewaySettlements uses x-service-token and paginates all pages', async (t) => {
  const seenHeaders: Record<string, string>[] = [];
  const seenUrls: string[] = [];

  const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(input);
    seenUrls.push(urlStr);
    seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
    const page = new URL(urlStr).searchParams.get('page');
    if (page === '1') {
      return new Response(
        JSON.stringify({
          data: [{ id: 's1' }, { id: 's2' }],
          meta: { hasMore: true, totalPages: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        data: [{ id: 's2' }, { id: 's3' }],
        meta: { hasMore: false, totalPages: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const records = await fetchAllGatewaySettlements(
    'http://gateway.local',
    { merchantId: 'mer_1' },
    {},
    'secret-service-token',
    5000,
    mockFetch,
    2,
  );

  t.equal(seenUrls.length, 2, 'fetched both pages');
  t.equal(seenHeaders[0]['x-service-token'], 'secret-service-token', 'sent x-service-token header');
  t.equal(seenHeaders[0]['Authorization'], undefined, 'did not send invalid Bearer JWT');
  t.deepEqual(
    records.map((r) => r.id),
    ['s1', 's2', 's3'],
    'deduplicated and aggregated all pages',
  );

  const unauthRes = await fastify.inject({
    method: 'GET',
    url: '/api/settlements/reconcile/report',
  });
  t.equal(unauthRes.statusCode, 401, 'unauthenticated /api/settlements/reconcile/report returns 401');
  t.end();
});

test('#1229: unified merchant and item validation enforces feeSchedules, min/max, UTC daily limit, and SupportedAsset', (t) => {
  const utcStart = getUtcDayStart(new Date('2026-06-15T23:45:12.123Z'));
  t.equal(utcStart.toISOString(), '2026-06-15T00:00:00.000Z', 'uses UTC day boundary');

  const missingFee = validateMerchantForSettlement({ id: 'm1', kycStatus: 'approved', settings: {} });
  t.equal(missingFee.ok, false, 'rejects merchant without fee configuration');

  const suspended = validateMerchantForSettlement({
    id: 'm1',
    kycStatus: 'rejected',
    settings: { feeBps: 100 },
  });
  t.equal(suspended.ok, false);
  if (!suspended.ok) t.equal(suspended.statusCode, 403);

  const validMerchant = validateMerchantForSettlement({
    id: 'm1',
    kycStatus: 'approved',
    settings: {
      feeBps: 150,
      minSettlementAmount: '10',
      maxSettlementAmount: '500',
      dailySettlementLimit: '600',
      feeSchedules: [{ asset: 'USDC', bps: 50 }],
    },
  });
  t.equal(validMerchant.ok, true);
  if (!validMerchant.ok) return t.end();

  const badAsset = validateAndComputeSettlementItem({
    amount: '100',
    asset: 'NOT_A_REAL_ASSET',
    settings: validMerchant.settings,
    currentDailyTotal: 0,
    envDailyLimit: 10_000,
    monthlyVolume: 0,
    discountTiers: [],
  });
  t.equal(badAsset.ok, false, 'rejects unsupported asset');

  const belowMin = validateAndComputeSettlementItem({
    amount: '5',
    asset: 'USDC',
    settings: validMerchant.settings,
    currentDailyTotal: 0,
    envDailyLimit: 10_000,
    monthlyVolume: 0,
    discountTiers: [],
  });
  t.equal(belowMin.ok, false, 'rejects amount below minSettlementAmount');

  const aboveDaily = validateAndComputeSettlementItem({
    amount: '200',
    asset: 'USDC',
    settings: validMerchant.settings,
    currentDailyTotal: 450,
    envDailyLimit: 10_000,
    monthlyVolume: 0,
    discountTiers: [],
  });
  t.equal(aboveDaily.ok, false, 'rejects when merchant dailySettlementLimit exceeded');
  if (!aboveDaily.ok) t.equal(aboveDaily.statusCode, 429);

  const okItem = validateAndComputeSettlementItem({
    amount: '100',
    asset: 'USDC',
    settings: validMerchant.settings,
    currentDailyTotal: 0,
    envDailyLimit: 10_000,
    monthlyVolume: 0,
    discountTiers: [],
  });
  t.equal(okItem.ok, true);
  if (okItem.ok) {
    t.equal(okItem.feeBps, 50, 'applies asset-specific feeSchedules bps');
    t.equal(okItem.amounts.feeAmount, '0');
  }
  t.end();
});

test.onFinish(() => {
  const timer = setTimeout(() => process.exit(0), 1500);
  timer.unref?.();
  void closeTestResources()
    .catch(() => undefined)
    .finally(() => process.exit(0));
});

