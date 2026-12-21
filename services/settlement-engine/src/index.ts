/**
 * Settlement Engine — BettaPay Backend
 *
 * Handles settlement processing with fee deduction and audit trail.
 *
 * Endpoints:
 *   GET  /api/settlements         — list all settlements
 *   POST /api/settlements         — create and process a settlement
 */

import Fastify from 'fastify';
import cors from '@fastify/cors';
import crypto from 'crypto';
import { validateEnv, CreateSettlementBody } from '@bettapay/validation';
import { Queue, Worker } from 'bullmq';

const env = validateEnv(process.env);
const PORT = Number(process.env.PORT ?? '3001');

const fastify = Fastify({ 
  logger: true,
  genReqId: function (req) {
    return (req.headers['x-request-id'] as string) || crypto.randomUUID();
  }
});

fastify.register(cors, { 
  origin: env.ALLOWED_ORIGINS.split(',').map(o => o.trim()) 
});

const redisConnection = new URL(env.REDIS_URL);
const connectionParams = {
  host: redisConnection.hostname,
  port: parseInt(redisConnection.port || '6379', 10),
};

const settlementQueue = new Queue('settlements', { connection: connectionParams });

const worker = new Worker('settlements', async job => {
  console.log(`[Settlement Worker] Processing job ${job.id}`);
  // In a real app, this interacts with Soroban
}, { connection: connectionParams });

// In-memory store for development (Gateway uses DB, this worker processes memory queue)
const settlements: any[] = [];

// Mock function to simulate fetching per-merchant fee rules from governance contract / API gateway
async function fetchMerchantFeeBps(merchantId: string): Promise<number> {
  // Real implementation would fetch this from Soroban via indexer or gateway DB
  return 100; // default 100 bps
}

fastify.get('/api/settlements', async (request, reply) => {
  return { settlements, total: settlements.length };
});

fastify.post('/api/settlements/bulk', async (request, reply) => {
  const body = request.body as { items?: unknown };
  if (!Array.isArray(body?.items) || body.items.length === 0) {
    return reply.code(400).send({ error: 'items must be a non-empty array' });
  }
  const results = [];
  for (const item of body.items) {
    const parsed = CreateSettlementBody.parse(item);
    const gross = parseFloat(parsed.amount ?? '0');
    if (gross <= 0) return reply.code(400).send({ error: 'amount must be > 0' });
    const feeBps = await fetchMerchantFeeBps(parsed.merchantId!);
    const fee = (gross * feeBps) / 10_000;
    const record = {
      id: 'set_' + crypto.randomUUID().replace(/-/g, ''),
      merchantId: parsed.merchantId!,
      grossAmount: gross.toFixed(2),
      feeAmount: fee.toFixed(2),
      netAmount: (gross - fee).toFixed(2),
      feeBps,
      asset: parsed.asset!,
      status: 'completed',
      contractRef: env.SETTLEMENT_CONTRACT_ID,
      createdAt: new Date().toISOString(),
    };
    settlements.unshift(record);
    await settlementQueue.add('process-settlement', record);
    results.push(record);
  }
  return reply.code(201).send({ settlements: results });
});

fastify.post('/api/settlements', async (request, reply) => {
  try {
    const d = CreateSettlementBody.parse(request.body);
    const gross = parseFloat(d.amount ?? '0');
    if (gross <= 0) return reply.code(400).send({ error: 'amount must be > 0' });

    // Fetch dynamic fee rules
    const feeBps = await fetchMerchantFeeBps(d.merchantId!);
    
    const fee = (gross * feeBps) / 10_000;
    const net = gross - fee;

    const record = {
      id: 'set_' + crypto.randomUUID().replace(/-/g, ''),
      merchantId: d.merchantId!,
      grossAmount: gross.toFixed(2),
      feeAmount: fee.toFixed(2),
      netAmount: net.toFixed(2),
      feeBps: feeBps,
      asset: d.asset ?? 'USDC',
      status: 'completed',
      contractRef: env.SETTLEMENT_CONTRACT_ID,
      createdAt: new Date().toISOString(),
    };

    settlements.unshift(record);
    await settlementQueue.add('process-settlement', record);

    return reply.code(201).send(record);
  } catch (error) {
    return reply.code(400).send({ error: 'Invalid request payload' });
  }
});

const start = async () => {
  try {
    await fastify.listen({ port: PORT, host: '0.0.0.0' });
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};
start();
