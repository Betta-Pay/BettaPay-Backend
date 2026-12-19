/**
 * #1245 — POST /api/webhooks must reject a target that resolves to a
 * private, loopback, link-local, or cloud-metadata address, the same way
 * the existing webhook test-ping endpoint already does (#900/#1079).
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

const { fastify, prisma, cacheState } = await import('./index.js');

const AUTH = { 'x-service-token': 'test-secret-that-is-at-least-16-chars' };

function registerWebhook(url: string) {
  return fastify.inject({
    method: 'POST',
    url: '/api/webhooks',
    headers: AUTH,
    payload: { url },
  });
}

function installCreateMock() {
  const original = prisma.$transaction.bind(prisma);
  prisma.$transaction = (async (fn: any) =>
    fn({
      webhookSubscription: {
        create: async (args: any) => ({ ...args.data }),
      },
    })) as any;
  return () => {
    prisma.$transaction = original;
  };
}

test('POST /api/webhooks - rejects a target that resolves directly to a loopback IP literal', async (t) => {
  await fastify.ready();
  const restore = installCreateMock();
  try {
    const res = await registerWebhook('https://127.0.0.1/webhook');
    t.equal(res.statusCode, 400, 'loopback IP literal is rejected');
    const body = JSON.parse(res.body);
    t.equal(body.error?.code, 'VALIDATION_ERROR');
    t.match(body.error?.message ?? '', /private|loopback|metadata/i);
  } finally {
    restore();
    t.end();
  }
});

test('POST /api/webhooks - rejects a cloud-metadata IP literal (169.254.169.254)', async (t) => {
  await fastify.ready();
  const restore = installCreateMock();
  try {
    const res = await registerWebhook('https://169.254.169.254/latest/meta-data');
    t.equal(res.statusCode, 400, 'cloud-metadata IP literal is rejected');
  } finally {
    restore();
    t.end();
  }
});

test('POST /api/webhooks - rejects an IPv4-mapped IPv6 loopback literal', async (t) => {
  await fastify.ready();
  const restore = installCreateMock();
  try {
    const res = await registerWebhook('https://[::ffff:127.0.0.1]/webhook');
    t.equal(res.statusCode, 400, 'IPv4-mapped IPv6 loopback is rejected');
  } finally {
    restore();
    t.end();
  }
});

test('POST /api/webhooks - a hostname that resolves to a private IP is rejected (DNS rebinding)', async (t) => {
  await fastify.ready();
  const restore = installCreateMock();
  const { default: dns } = await import('node:dns');
  const originalLookup = dns.promises.lookup;
  (dns.promises as any).lookup = (async () => [{ address: '10.0.0.5', family: 4 }]) as any;
  try {
    const res = await registerWebhook('https://internal-looking-host.example/webhook');
    t.equal(res.statusCode, 400, 'a hostname resolving to a private address is rejected');
  } finally {
    (dns.promises as any).lookup = originalLookup;
    restore();
    t.end();
  }
});

test('POST /api/webhooks - accepts a public IP literal without requiring DNS resolution', async (t) => {
  await fastify.ready();
  cacheState.subscriptions = null;
  const restore = installCreateMock();
  try {
    const res = await registerWebhook('https://93.184.216.34/webhook');
    t.equal(res.statusCode, 201, 'a public IP literal is accepted');
  } finally {
    restore();
    t.end();
  }
});

test('POST /api/webhooks - a hostname resolving only to public addresses is accepted', async (t) => {
  await fastify.ready();
  cacheState.subscriptions = null;
  const restore = installCreateMock();
  const { default: dns } = await import('node:dns');
  const originalLookup = dns.promises.lookup;
  (dns.promises as any).lookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as any;
  try {
    const res = await registerWebhook('https://merchant-webhook.example/webhook');
    t.equal(res.statusCode, 201, 'a hostname resolving only to public addresses is accepted');
  } finally {
    (dns.promises as any).lookup = originalLookup;
    restore();
    t.end();
  }
});
