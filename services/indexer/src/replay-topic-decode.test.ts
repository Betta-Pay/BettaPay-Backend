/**
 * Issue #1250 — runReplayJob decodes ScVal topics the same way
 * preparePolledEvent does (via decodeEventTopics), instead of
 * `evt.topic.map(String)`, which stringified a real ScVal object to the
 * literal text "[object Object]" rather than its decoded value.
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
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';

const { prisma, runReplayJob } = await import('./index.js');

const CONTRACT_ID = 'CDLZFC3SYXDT4MMSTXTU4Z4VABMFR6SPLPNCZF656SIHPXT6LPWEEXGO';

test('#1250: runReplayJob decodes a real ScVal topic instead of stringifying it to "[object Object]"', async (t) => {
  const originalFindMany = prisma.indexedEvent.findMany;
  const originalCreate = prisma.indexedEvent.create;

  // A real ScVal, matching how `preparePolledEvent`'s own tests build one
  // (event-decode.test.ts) -- `String(scVal)` on this would produce
  // "[object Object]", not "PaymentInitiated".
  const topicScVal = nativeToScVal('PaymentInitiated', { type: 'symbol' });
  const mockEvent = {
    id: 'evt-replay-topic-1',
    ledger: 900,
    topic: [topicScVal],
    value: xdr.ScVal.scvU32(1),
    contractId: { toString: () => CONTRACT_ID },
  };

  const createdRows: any[] = [];
  prisma.indexedEvent.findMany = (async () => []) as any;
  prisma.indexedEvent.create = (async ({ data }: any) => {
    createdRows.push(data);
    return data;
  }) as any;

  const mockRpcServer = {
    async getEvents(req: { startLedger?: number; cursor?: string }) {
      if (req.cursor) {
        return { events: [], cursor: '', latestLedger: 900 };
      }
      return {
        events: [mockEvent] as any,
        cursor: 'cursor-done',
        latestLedger: 900,
      };
    },
  };

  try {
    await runReplayJob(
      'replay-test-1250',
      {
        fromLedger: 900,
        toLedger: 900,
        contractId: CONTRACT_ID,
        force: false,
      },
      {
        rpcServer: mockRpcServer as any,
      },
    );

    t.equal(createdRows.length, 1, 'the one mock event was replayed');
    t.deepEqual(
      createdRows[0].topics,
      ['PaymentInitiated'],
      'the topic is decoded to its real symbol value, not stringified to [object Object]',
    );
    t.equal(
      createdRows[0].type,
      'PaymentInitiated',
      'type (topics[0]) is the decoded value too, since it is derived from the same topics array',
    );
    t.notOk(
      (createdRows[0].topics as string[]).some((topic) => topic.includes('[object')),
      'no topic stringifies to the "[object Object]" regression this issue describes',
    );
  } finally {
    prisma.indexedEvent.findMany = originalFindMany;
    prisma.indexedEvent.create = originalCreate;
  }

  t.end();
});

test.onFinish(() => {
  process.exit(process.exitCode ?? 0);
});
