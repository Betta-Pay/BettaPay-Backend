/**
 * Issue #1262 — GET /api/merchants/:id's error branches previously
 * returned `{ error: createErrorResponse(...) }`, double-wrapping
 * createErrorResponse's own already-enveloped `{ error: { code, message } }`
 * return value into `{ error: { error: { code, message } } }`. Pins the
 * real response body against the single-nested ADR-009 shape.
 */
import test from 'tape';
import { createTestApp, generateTestJwt } from './test-utils.js';
import { MOCK_MERCHANT_ACTIVE } from './test-fixtures.js';

test('GET /api/merchants/:id returns a single-nested error envelope on 404', async (t) => {
  const { app } = await createTestApp({}, { merchants: [{ ...MOCK_MERCHANT_ACTIVE }] });
  const token = generateTestJwt(app, { merchantId: MOCK_MERCHANT_ACTIVE.id });

  const res = await app.inject({
    method: 'GET',
    url: '/api/merchants/does-not-exist',
    headers: { authorization: `Bearer ${token}` },
  });

  t.equal(res.statusCode, 404, 'returns 404');
  const body = JSON.parse(res.body);
  t.equal(body.error.code, 'NOT_FOUND', 'error.code is directly accessible (not error.error.code)');
  t.equal(body.error.message, 'Merchant not found');
  t.notOk(body.error.error, 'response is not double-nested');

  await app.close();
  t.end();
});

test('GET /api/merchants/:id returns a single-nested error envelope on 403', async (t) => {
  const otherMerchantId = 'merch_other_1';
  const { app } = await createTestApp(
    {},
    { merchants: [{ ...MOCK_MERCHANT_ACTIVE }, { ...MOCK_MERCHANT_ACTIVE, id: otherMerchantId }] },
  );
  // Token belongs to MOCK_MERCHANT_ACTIVE, but the request asks for a
  // different merchant's record.
  const token = generateTestJwt(app, { merchantId: MOCK_MERCHANT_ACTIVE.id });

  const res = await app.inject({
    method: 'GET',
    url: `/api/merchants/${otherMerchantId}`,
    headers: { authorization: `Bearer ${token}` },
  });

  t.equal(res.statusCode, 403, 'returns 403');
  const body = JSON.parse(res.body);
  t.equal(body.error.code, 'FORBIDDEN', 'error.code is directly accessible (not error.error.code)');
  t.notOk(body.error.error, 'response is not double-nested');

  await app.close();
  t.end();
});
