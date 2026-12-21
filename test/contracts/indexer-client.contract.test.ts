/**
 * Consumer-driven contract tests for the Indexer client.
 *
 * Verifies the client correctly parses indexer responses and handles error cases.
 * If the indexer changes its response shape, these tests will catch the breaking
 * change before it reaches production.
 */

import test from 'tape';
import { createIndexerClient } from '../../services/api-gateway/src/clients/indexer-client.js';

const BASE = 'http://indexer:3003';

// ── Expected response contracts ─────────────────────────────────────────────

const VALID_EVENTS_RESPONSE = {
  data: [
    {
      id: 'evt_abc123',
      contractId: 'C123',
      topics: ['PaymentCompleted'],
      type: 'PaymentCompleted',
      rawValue: 'AAAA',
      ledger: 50000000,
      indexedAt: new Date().toISOString(),
    },
  ],
  pagination: { page: 1, limit: 50, total: 1 },
};

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

// ── Contract: successful payment-event query ────────────────────────────────

test('contract: indexer-client parses valid payment-event response', async (t) => {
  const client = createIndexerClient({
    baseUrl: BASE,
    serviceToken: 'test-secret',
    fetchImpl: async () => jsonResponse(VALID_EVENTS_RESPONSE),
  });

  const events = await client.getPaymentEvents('merchant_001');

  t.ok(Array.isArray(events), 'returns an event array');
  t.equal(events?.length, 1, 'returns the matching payment event');
  t.equal(events?.[0]?.id, 'evt_abc123', 'event id matches');
  t.equal(events?.[0]?.type, 'PaymentCompleted', 'event type matches');
  t.end();
});

// ── Contract: error responses ───────────────────────────────────────────────

test('contract: indexer-client returns null on 503', async (t) => {
  const client = createIndexerClient({
    baseUrl: BASE,
    serviceToken: 'test-secret',
    fetchImpl: async () => jsonResponse({ error: 'Service Unavailable' }, false, 503),
  });

  const events = await client.getPaymentEvents('merchant_001');
  t.equal(events, null, 'returns null on 503');
  t.end();
});

test('contract: indexer-client returns null on network timeout', async (t) => {
  const client = createIndexerClient({
    baseUrl: BASE,
    serviceToken: 'test-secret',
    fetchImpl: async () => { throw new Error('ETIMEDOUT'); },
  });

  const events = await client.getPaymentEvents('merchant_001');
  t.equal(events, null, 'returns null on timeout');
  t.end();
});

// ── Contract: tracing headers ───────────────────────────────────────────────

test('contract: indexer-client forwards tracing headers', async (t) => {
  let sentHeaders: Record<string, string> | undefined;
  const client = createIndexerClient({
    baseUrl: BASE,
    serviceToken: 'test-secret',
    fetchImpl: async (_url, init) => {
      sentHeaders = (init?.headers ?? {}) as Record<string, string>;
      return jsonResponse(VALID_EVENTS_RESPONSE);
    },
  });

  await client.getPaymentEvents('merchant_001', {
    'x-request-id': 'req-abc',
    'x-trace-id': 'trace-def',
  });

  t.equal(sentHeaders?.['x-request-id'], 'req-abc', 'forwards x-request-id');
  t.equal(sentHeaders?.['x-trace-id'], 'trace-def', 'forwards x-trace-id');
  t.end();
});
