import test from 'tape';
import sinon from 'sinon';
import Redis from 'ioredis';
import { Keypair } from '@stellar/stellar-sdk';
import { buildApp } from './index.js';
import { createMockPrisma } from './test-utils.js';
import {
  WalletChallengeStore,
  WALLET_CHALLENGE_TTL_MS,
  walletChallengeKey,
  type WalletChallengeRedis,
} from './wallet-challenge-store.js';

// Issue #554 — wallet auth challenges had no server-side expiry store: they
// sat in a per-process Map that nothing evicted, no other instance could see,
// and that survived every failed verification attempt. They now live in Redis
// under a TTL and are consumed by the first verification attempt.

const ADDRESS = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';

/**
 * An in-memory Redis with a clock we control, so TTL expiry can be observed
 * without waiting five minutes.
 */
function fakeRedis(startAt = 1_700_000_000_000) {
  const entries = new Map<string, { value: string; expiresAt: number }>();
  const sortedSets = new Map<string, Map<string, number>>();
  const sortedSetExpiries = new Map<string, number>();
  let clock = startAt;

  function live(key: string) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (clock >= entry.expiresAt) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  const redis: WalletChallengeRedis & {
    set: (key: string, value: string, mode: string, ttl: number, ...options: string[]) => Promise<unknown>;
    raw: typeof entries;
    now: () => number;
    advance: (ms: number) => void;
    ttlOf: (key: string) => number | null;
    exists: (key: string) => Promise<number>;
    ttl: (key: string) => Promise<number>;
    incr: (key: string) => Promise<number>;
    incrby: (key: string, delta: number) => Promise<number>;
    zadd: (key: string, score: number, member: string) => Promise<number>;
    zcard: (key: string) => Promise<number>;
    zrange: (key: string, start: number, stop: number) => Promise<string[]>;
    zrem: (key: string, ...members: string[]) => Promise<number>;
  } = {
    async set(key, value, mode: string, ttl: number, ...options: string[]) {
      if (mode !== 'PX' && mode !== 'EX') throw new Error(`unexpected mode ${mode}`);
      if (options.includes('NX') && live(key)) return null;
      const ttlMs = mode === 'PX' ? ttl : ttl * 1000;
      entries.set(key, { value, expiresAt: clock + ttlMs });
      return 'OK';
    },
    // Emulates the Lua GET+DEL script used by consume(): the key is read and
    // deleted atomically, honouring TTL exactly like Redis would — a key past
    // its TTL behaves as missing. Extra script/numKeys args are accepted for
    // signature compatibility and validated loosely.
    async eval(script, numKeys, ...args) {
      if (typeof script !== 'string' || numKeys !== 1 || args.length < 1) {
        throw new Error('unexpected eval call shape');
      }
      const key = args[0];
      const entry = live(key);
      entries.delete(key);
      return entry ? entry.value : null;
    },
    async getdel(key) {
      const entry = live(key);
      entries.delete(key);
      return entry ? entry.value : null;
    },
    async del(key) {
      entries.delete(key);
      sortedSets.delete(key);
      sortedSetExpiries.delete(key);
      return 1;
    },
    async exists(key) {
      return live(key) || (sortedSets.has(key) && clock < (sortedSetExpiries.get(key) ?? Infinity)) ? 1 : 0;
    },
    async ttl(key) {
      const entry = live(key);
      if (entry) return Math.max(0, Math.ceil((entry.expiresAt - clock) / 1000));
      const sortedSet = sortedSets.get(key);
      if (sortedSet && clock < (sortedSetExpiries.get(key) ?? Infinity)) {
        const expiry = sortedSetExpiries.get(key);
        return expiry === undefined ? -1 : Math.max(0, Math.ceil((expiry - clock) / 1000));
      }
      return -2;
    },
    async expire(key, seconds) {
      const expiresAt = clock + seconds * 1000;
      const entry = live(key);
      if (entry) entry.expiresAt = expiresAt;
      else if (sortedSets.has(key)) sortedSetExpiries.set(key, expiresAt);
      else return 0;
      return 1;
    },
    async incr(key) {
      return redis.incrby(key, 1);
    },
    async incrby(key, delta) {
      const current = Number(live(key)?.value ?? '0');
      const entry = live(key);
      entries.set(key, {
        value: String(current + delta),
        expiresAt: entry?.expiresAt ?? Number.POSITIVE_INFINITY,
      });
      return current + delta;
    },
    async zadd(key, score, member) {
      const set = sortedSets.get(key) ?? new Map<string, number>();
      set.set(member, Number(score));
      sortedSets.set(key, set);
      return 1;
    },
    async zcard(key) {
      return sortedSets.get(key)?.size ?? 0;
    },
    async zrange(key, start, stop) {
      const members = [...(sortedSets.get(key) ?? new Map())]
        .sort((left, right) => left[1] - right[1])
        .map(([member]) => member);
      const from = start < 0 ? Math.max(0, members.length + start) : start;
      const to = stop < 0 ? members.length + stop + 1 : stop + 1;
      return members.slice(from, to);
    },
    async zrem(key, ...members) {
      const set = sortedSets.get(key);
      if (!set) return 0;
      let removed = 0;
      for (const member of members) removed += set.delete(member) ? 1 : 0;
      return removed;
    },
    raw: entries,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    ttlOf: (key: string) => {
      const entry = entries.get(key);
      return entry ? entry.expiresAt - clock : null;
    },
  };

  return redis;
}

// ── Storage with a TTL ─────────────────────────────────────────────────────

test('issuing a challenge stores it under a TTL', async (t) => {
  const redis = fakeRedis();
  const store = new WalletChallengeStore(redis, { now: redis.now });

  const issued = await store.issue(ADDRESS);

  t.equal(
    issued.challenge.length,
    65,
    'a challenge is generated (32-byte nonce + 32-byte secret, colon-joined)',
  );
  t.equal(
    issued.expiresAt,
    redis.now() + WALLET_CHALLENGE_TTL_MS,
    'the deadline is recorded on the challenge',
  );
  t.equal(
    redis.ttlOf(walletChallengeKey(ADDRESS)),
    WALLET_CHALLENGE_TTL_MS,
    'the Redis key carries a matching TTL',
  );

  const stored = JSON.parse(redis.raw.get(walletChallengeKey(ADDRESS))!.value);
  t.equal(stored.expiresAt, issued.expiresAt, 'the deadline is persisted, not just returned');
  t.end();
});

test('two challenges for the same address are different, and only the latest stands', async (t) => {
  const redis = fakeRedis();
  const store = new WalletChallengeStore(redis, { now: redis.now });

  const first = await store.issue(ADDRESS);
  const second = await store.issue(ADDRESS);

  t.notEqual(first.challenge, second.challenge, 'each issue mints a fresh challenge');

  const consumed = await store.consume(ADDRESS);
  t.equal(consumed.status, 'valid', 'a challenge is outstanding');
  if (consumed.status === 'valid') {
    t.equal(consumed.challenge.challenge, second.challenge, 'the reissued challenge replaced the first');
  }
  t.end();
});

// ── Expiry ─────────────────────────────────────────────────────────────────

test('a challenge reaped by its Redis TTL is not found', async (t) => {
  const redis = fakeRedis();
  const store = new WalletChallengeStore(redis, { now: redis.now });

  await store.issue(ADDRESS);
  redis.advance(WALLET_CHALLENGE_TTL_MS);

  const consumed = await store.consume(ADDRESS);
  t.equal(consumed.status, 'not_found', 'the key is gone once its TTL elapses');
  t.end();
});

test('a challenge that outlives its TTL is still rejected as expired', async (t) => {
  // The record is deliberately left in place while the clock moves past its
  // deadline — clock skew, a TTL not yet reaped, a restored snapshot. The
  // server-side deadline check must reject it regardless of Redis.
  const redis = fakeRedis();
  let clock = redis.now();
  const store = new WalletChallengeStore(redis, { now: () => clock });

  const issued = await store.issue(ADDRESS);
  clock = issued.expiresAt + 1;

  const consumed = await store.consume(ADDRESS);
  t.equal(consumed.status, 'expired', 'the recorded deadline is enforced by the server');
  t.equal(
    redis.raw.has(walletChallengeKey(ADDRESS)),
    false,
    'the expired challenge is removed rather than left to be retried',
  );
  t.end();
});

test('a challenge one millisecond inside its deadline is still valid', async (t) => {
  const redis = fakeRedis();
  let clock = redis.now();
  const store = new WalletChallengeStore(redis, { now: () => clock });

  const issued = await store.issue(ADDRESS);
  clock = issued.expiresAt;

  const consumed = await store.consume(ADDRESS);
  t.equal(consumed.status, 'valid', 'the deadline itself is inclusive');
  t.end();
});

// ── Single use ─────────────────────────────────────────────────────────────

test('a challenge can be consumed exactly once', async (t) => {
  const redis = fakeRedis();
  const store = new WalletChallengeStore(redis, { now: redis.now });

  await store.issue(ADDRESS);

  const first = await store.consume(ADDRESS);
  const second = await store.consume(ADDRESS);

  t.equal(first.status, 'valid', 'the first attempt gets the challenge');
  t.equal(second.status, 'not_found', 'the second attempt finds nothing');
  t.end();
});

test('consuming is atomic, so concurrent attempts cannot both win', async (t) => {
  const redis = fakeRedis();
  const store = new WalletChallengeStore(redis, { now: redis.now });

  await store.issue(ADDRESS);
  const results = await Promise.all([store.consume(ADDRESS), store.consume(ADDRESS)]);
  const valid = results.filter((r) => r.status === 'valid');

  t.equal(valid.length, 1, 'exactly one of two concurrent verifications gets the challenge');
  t.end();
});

test('consuming is atomic under 10 concurrent verify calls (#611)', async (t) => {
  // This is the real, currently-wired consume path (the Lua GET+DEL script
  // in wallet-challenge-store.ts's `consume()`), exercised at the
  // concurrency level #611 calls for — not the separate hand-rolled
  // get-then-del reimplementation in wallet-auth-challenge.test.ts, which
  // duplicates route logic that isn't actually what index.ts wires up (see
  // that file's own removal in this change).
  const redis = fakeRedis();
  const store = new WalletChallengeStore(redis, { now: redis.now });

  await store.issue(ADDRESS);
  const results = await Promise.all(
    Array.from({ length: 10 }, () => store.consume(ADDRESS)),
  );
  const valid = results.filter((r) => r.status === 'valid');
  const notFound = results.filter((r) => r.status === 'not_found');

  t.equal(valid.length, 1, 'exactly one of ten concurrent verifications gets the challenge');
  t.equal(notFound.length, 9, 'the other nine find nothing outstanding');
  t.end();
});

test('a corrupt record is discarded rather than trusted', async (t) => {
  const redis = fakeRedis();
  const store = new WalletChallengeStore(redis, { now: redis.now });

  await redis.set(walletChallengeKey(ADDRESS), 'not json', 'PX', 60_000);
  t.equal((await store.consume(ADDRESS)).status, 'not_found', 'unparseable record');

  await redis.set(walletChallengeKey(ADDRESS), JSON.stringify({ challenge: 1 }), 'PX', 60_000);
  t.equal((await store.consume(ADDRESS)).status, 'not_found', 'record without a usable deadline');
  t.end();
});

test('Redis failures surface to the caller', async (t) => {
  const failing: WalletChallengeRedis = {
    async set() { throw new Error('Redis connection failed'); },
    async eval() { throw new Error('Redis connection failed'); },
    async del() { throw new Error('Redis connection failed'); },
  };
  const store = new WalletChallengeStore(failing);

  await store.issue(ADDRESS).then(
    () => t.fail('issue should reject'),
    (err) => t.equal(err.message, 'Redis connection failed', 'issue propagates the failure'),
  );
  await store.consume(ADDRESS).then(
    () => t.fail('consume should reject'),
    (err) => t.equal(err.message, 'Redis connection failed', 'consume propagates the failure'),
  );
  t.end();
});

// ── The routes ─────────────────────────────────────────────────────────────

/** Stubs ioredis so the real gateway routes talk to the fake store above. */
function stubRedis(redis: ReturnType<typeof fakeRedis>) {
  const stubs = [
    sinon.stub(Redis.prototype, 'set').callsFake((...args: any[]) =>
      (redis.set as any)(...args) as any,
    ),
    sinon.stub(Redis.prototype, 'eval').callsFake((...args: any[]) =>
      (redis.eval as any)(args[0], args[1], ...args.slice(2)) as any,
    ),
    sinon.stub(Redis.prototype, 'getdel').callsFake((key: any) => redis.getdel(key) as any),
    sinon.stub(Redis.prototype, 'del').callsFake((key: any) => redis.del(key) as any),
    sinon.stub(Redis.prototype, 'get').callsFake((key: any) => {
      const entry = (redis as any).raw?.get(key);
      if (!entry) return Promise.resolve(null);
      if ((redis as any).now && (redis as any).now() >= entry.expiresAt) {
        (redis as any).raw.delete(key);
        return Promise.resolve(null);
      }
      return Promise.resolve(entry.value);
    }),
    sinon.stub(Redis.prototype, 'exists').callsFake((key: any) => redis.exists(key) as any),
    sinon.stub(Redis.prototype, 'ttl').callsFake((key: any) => redis.ttl(key) as any),
    sinon.stub(Redis.prototype, 'zadd').callsFake((key: any, score: any, member: any) => redis.zadd(key, score, member) as any),
    sinon.stub(Redis.prototype, 'zcard').callsFake((key: any) => redis.zcard(key) as any),
    sinon.stub(Redis.prototype, 'zrange').callsFake((key: any, start: any, stop: any) => redis.zrange(key, start, stop) as any),
    sinon.stub(Redis.prototype, 'zrem').callsFake((key: any, ...members: any[]) => redis.zrem(key, ...members) as any),
    sinon.stub(Redis.prototype, 'incr').callsFake((key: any) => redis.incr(key) as any),
    sinon.stub(Redis.prototype, 'incrby').callsFake((key: any, delta: any) => redis.incrby(key, delta) as any),
    sinon.stub(Redis.prototype, 'expire').callsFake((key: any, seconds: any) => redis.expire(key, seconds) as any),
  ];
  return () => stubs.forEach((s) => s.restore());
}

async function withApp(
  redis: ReturnType<typeof fakeRedis>,
  fn: (app: ReturnType<typeof buildApp>) => Promise<void>,
  merchants: any[] = [],
) {
  const restore = stubRedis(redis);
  const app = await buildApp({ prisma: createMockPrisma({ merchants }) as any, logger: false });
  try {
    await app.ready();
    await fn(app);
  } finally {
    await app.close();
    restore();
  }
}

const challengeRequest = (app: any, address = ADDRESS) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/challenge',
    headers: { 'x-csrf-check': '1' },
    payload: { address },
  });

const verifyRequest = (
  app: any,
  signature = 'aa'.repeat(64),
  address = ADDRESS,
  url = '/api/auth/verify',
  nonce?: string,
) =>
  app.inject({
    method: 'POST',
    url,
    headers: { 'x-csrf-check': '1' },
    payload: { address, signature, ...(nonce ? { nonce } : {}) },
  });

test('POST /api/auth/challenge persists the challenge with a TTL', async (t) => {
  const redis = fakeRedis();
  await withApp(redis, async (app) => {
    const res = await challengeRequest(app);
    const body = JSON.parse(res.body);

    t.equal(res.statusCode, 200, 'a challenge is issued');
    t.ok(body.challenge, 'the challenge is returned to the caller');
    t.ok(Date.parse(body.expiresAt) > Date.now(), 'the caller is told when it expires');

    const ttl = redis.ttlOf(walletChallengeKey(ADDRESS));
    t.equal(ttl, WALLET_CHALLENGE_TTL_MS, 'the stored key expires on its own');
  });
  t.end();
});

test('POST /api/auth/verify rejects an expired challenge', async (t) => {
  const redis = fakeRedis();
  await withApp(redis, async (app) => {
    await challengeRequest(app);

    // Age the stored record past its deadline, leaving the key in place.
    const key = walletChallengeKey(ADDRESS);
    const record = JSON.parse(redis.raw.get(key)!.value);
    record.expiresAt = Date.now() - 1;
    redis.raw.set(key, { value: JSON.stringify(record), expiresAt: redis.now() + 60_000 });

    const res = await verifyRequest(app);
    t.equal(res.statusCode, 400, 'an expired challenge is refused');
    t.equal(
      JSON.parse(res.body).error.message,
      'Challenge expired',
      'the caller is told the challenge expired',
    );
    t.equal(redis.raw.has(key), false, 'the expired challenge is cleared');
  });
  t.end();
});

test('POST /api/auth/verify rejects a challenge Redis has already reaped', async (t) => {
  const redis = fakeRedis();
  await withApp(redis, async (app) => {
    await challengeRequest(app);
    redis.advance(WALLET_CHALLENGE_TTL_MS);

    const res = await verifyRequest(app);
    t.equal(res.statusCode, 409, 'a reaped challenge is refused consistently');
    t.equal(
      JSON.parse(res.body).error.message,
      'Wallet challenge already used',
      'both verification endpoints use the same missing-challenge response',
    );
  });
  t.end();
});

test('POST /api/auth/verify consumes the challenge even when the signature is wrong', async (t) => {
  const redis = fakeRedis();
  await withApp(redis, async (app) => {
    await challengeRequest(app);

    const first = await verifyRequest(app);
    t.equal(first.statusCode, 401, 'an invalid signature is rejected');
    t.equal(
      redis.raw.has(walletChallengeKey(ADDRESS)),
      false,
      'the challenge is consumed by the attempt',
    );

    const second = await verifyRequest(app);
    t.equal(second.statusCode, 409, 'the challenge cannot be retried');
    t.equal(
      JSON.parse(second.body).error.message,
      'Wallet challenge already used',
      'a second signature guess has nothing to guess against',
    );
  });
  t.end();
});

test('POST /api/auth/verify without an outstanding challenge is refused', async (t) => {
  const redis = fakeRedis();
  await withApp(redis, async (app) => {
    const res = await verifyRequest(app);
    t.equal(res.statusCode, 409, 'nothing to verify against');
  });
  t.end();
});

test('both wallet verification routes share signature decoding, nonce use, provisioning and token issuance', async (t) => {
  const redis = fakeRedis();
  await withApp(redis, async (app) => {
    for (const [url, encoding] of [
      ['/api/auth/verify', 'hex'],
      ['/api/auth/wallet/verify', 'base64'],
    ] as const) {
      const keypair = Keypair.random();
      const address = keypair.publicKey();
      await challengeRequest(app, address);
      const challenge = JSON.parse(redis.raw.get(walletChallengeKey(address))!.value);
      const signatureBytes = keypair.sign(Buffer.from(challenge.challenge, 'utf8'));
      const signature = signatureBytes.toString(encoding);
      const result = await verifyRequest(app, signature, address, url, challenge.nonce);
      const body = JSON.parse(result.body);
      const tokenPayload = app.jwt.verify(body.token) as { merchantId?: string };

      t.equal(result.statusCode, 200, `${url} accepts a ${encoding} signature`);
      t.ok(body.token, `${url} returns a merchant token`);
      t.equal(body.address, address, `${url} returns the verified address`);
      t.equal(tokenPayload.merchantId, address, `${url} provisions and authenticates a new wallet`);
    }

    const sessionEntries = [...redis.raw.entries()].filter(([key]) => key.startsWith('session:'));
    t.equal(sessionEntries.length, 2, 'each successful verification registers a session');
    t.ok(sessionEntries.every(([, entry]) => entry.expiresAt > redis.now()), 'session records have finite expiry');
  });
  t.end();
});

test('authenticate rejects JWTs missing jti or merchantId', async (t) => {
  const redis = fakeRedis();
  await withApp(redis, async (app) => {
    const malformedPayloads = [
      { merchantId: ADDRESS },
      { jti: 'missing-merchant' },
    ];
    for (const payload of malformedPayloads) {
      const token = app.jwt.sign(payload);
      const result = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${token}`, 'x-csrf-check': '1' },
      });
      t.equal(result.statusCode, 401, 'malformed JWT claims are rejected');
    }
  });
  t.end();
});

test('authenticate rejects suspended and soft-deleted merchants immediately', async (t) => {
  for (const merchant of [
    { status: 'suspended', deletedAt: null },
    { status: 'active', deletedAt: new Date('2026-01-01T00:00:00.000Z') },
  ]) {
    const redis = fakeRedis();
    const address = Keypair.random().publicKey();
    await withApp(redis, async (app) => {
      const jti = `session-${address}`;
      await (redis.set as any)(`session:${jti}`, JSON.stringify({
        merchantId: address,
        deviceInfo: 'test',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }), 'EX', 3600);
      await redis.zadd(`sessions:${address}`, Date.now(), jti);

      const token = app.jwt.sign({ merchantId: address, ownerId: address, jti });
      const result = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${token}`, 'x-csrf-check': '1' },
      });
      t.equal(result.statusCode, 403, `${merchant.status} or deleted merchant is denied`);
    }, [{
      id: address,
      ownerId: address,
      settings: {},
      ...merchant,
    }]);
  }
  t.end();
});

test('the challenge routes report 503 when Redis is unreachable', async (t) => {
  const stubs = [
    sinon.stub(Redis.prototype, 'set').rejects(new Error('Redis connection failed')),
    sinon.stub(Redis.prototype, 'getdel').rejects(new Error('Redis connection failed')),
    sinon.stub(Redis.prototype, 'get').rejects(new Error('Redis connection failed')),
  ];
  const app = await buildApp({ prisma: createMockPrisma() as any, logger: false });

  try {
    await app.ready();

    const issued = await challengeRequest(app);
    t.equal(issued.statusCode, 503, 'issuing reports the store as unavailable');

    const verified = await verifyRequest(app);
    t.equal(verified.statusCode, 503, 'verifying reports the store as unavailable');
    t.equal(
      JSON.parse(verified.body).error.message,
      'Authentication service unavailable',
      'the failure is not mistaken for an invalid challenge',
    );
  } finally {
    await app.close();
    stubs.forEach((s) => s.restore());
  }
  t.end();
});
