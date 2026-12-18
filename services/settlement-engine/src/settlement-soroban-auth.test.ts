import test from 'tape';
import { UnrecoverableError } from 'bullmq';
import { Keypair } from '@stellar/stellar-sdk';
import { SorobanSettlementError } from '@bettapay/stellar-utils';
import {
  fastify,
  prisma,
  redis,
  baseSettlementProcessor,
  sorobanExecutor,
  closeTestResources,
} from './index.js';

process.env.NODE_ENV = 'test';

test('#1222: GET /api/settlements returns 401 when unauthenticated', async (t) => {
  const res = await fastify.inject({
    method: 'GET',
    url: '/api/settlements',
  });

  t.equal(res.statusCode, 401, 'unauthenticated GET /api/settlements returns 401');
  t.end();
});

test('#1220: baseSettlementProcessor invokes Soroban contract and persists txHash', async (t) => {
  const origContractId = process.env.SETTLEMENT_CONTRACT_ID;
  const origAdminSecret = process.env.ADMIN_SECRET;
  const origExecute = sorobanExecutor.execute;
  const origUpdate = prisma.settlement.update;
  const origRedisSet = redis.set;
  const origRedisEval = redis.eval;

  const updates: any[] = [];
  const validContract = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
  const validSecret = Keypair.random().secret();

  try {
    process.env.SETTLEMENT_CONTRACT_ID = validContract;
    process.env.ADMIN_SECRET = validSecret;
    redis.set = async () => 'OK' as any;
    redis.eval = async () => 1 as any;

    sorobanExecutor.execute = async (params) => {
      t.equal(params.settlementId, 'set_soroban_1');
      t.equal(params.merchantId, 'mer_soroban_1');
      t.equal(params.contractId, validContract);
      return { txHash: 'a'.repeat(64) };
    };

    prisma.settlement.update = async (args: any) => {
      updates.push(args.data);
      return {
        id: 'set_soroban_1',
        merchantId: 'mer_soroban_1',
        status: args.data.status,
        asset: 'USDC',
        grossAmount: '100',
        feeAmount: '1',
        netAmount: '99',
        feeBps: 100,
        feeSnapshot: null,
        webhookUrl: null,
        webhookHeaders: null,
        txHash: args.data.txHash ?? null,
      } as any;
    };

    await baseSettlementProcessor({
      id: 'job-1',
      name: 'process-settlement',
      attemptsMade: 0,
      opts: {},
      data: {
        id: 'set_soroban_1',
        merchantId: 'mer_soroban_1',
        grossAmount: '100',
        asset: 'USDC',
      },
    } as any);

    t.equal(updates[0].status, 'processing');
    t.equal(updates[1].status, 'completed');
    t.equal(updates[1].txHash, 'a'.repeat(64), 'persists on-chain txHash');
  } finally {
    process.env.SETTLEMENT_CONTRACT_ID = origContractId;
    process.env.ADMIN_SECRET = origAdminSecret;
    sorobanExecutor.execute = origExecute;
    prisma.settlement.update = origUpdate;
    redis.set = origRedisSet;
    redis.eval = origRedisEval;
  }
  t.end();
});

test('#1220: baseSettlementProcessor wraps permanent Soroban errors in UnrecoverableError', async (t) => {
  const origContractId = process.env.SETTLEMENT_CONTRACT_ID;
  const origAdminSecret = process.env.ADMIN_SECRET;
  const origExecute = sorobanExecutor.execute;
  const origUpdate = prisma.settlement.update;
  const origRedisSet = redis.set;
  const origRedisEval = redis.eval;

  try {
    process.env.SETTLEMENT_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
    process.env.ADMIN_SECRET = Keypair.random().secret();
    redis.set = async () => 'OK' as any;
    redis.eval = async () => 1 as any;

    prisma.settlement.update = async (args: any) => ({
      id: 'set_soroban_fail',
      merchantId: 'mer_soroban_1',
      status: args.data.status,
      webhookUrl: null,
    }) as any;

    sorobanExecutor.execute = async () => {
      throw new SorobanSettlementError('Invalid contract state', false);
    };

    try {
      await baseSettlementProcessor({
        id: 'job-2',
        name: 'process-settlement',
        attemptsMade: 0,
        opts: {},
        data: {
          id: 'set_soroban_fail',
          merchantId: 'mer_soroban_1',
          grossAmount: '100',
          asset: 'USDC',
        },
      } as any);
      t.fail('expected UnrecoverableError');
    } catch (err) {
      t.ok(err instanceof UnrecoverableError, 'permanent Soroban error becomes UnrecoverableError');
    }
  } finally {
    process.env.SETTLEMENT_CONTRACT_ID = origContractId;
    process.env.ADMIN_SECRET = origAdminSecret;
    sorobanExecutor.execute = origExecute;
    prisma.settlement.update = origUpdate;
    redis.set = origRedisSet;
    redis.eval = origRedisEval;
  }
  t.end();
});

test.onFinish(async () => {
  await closeTestResources().catch(() => undefined);
  process.exit(0);
});

