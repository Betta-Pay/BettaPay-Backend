/**
 * API Gateway — BettaPay Backend
 *
 * Unified REST entry point for the BettaPay platform.
 * Handles merchant registration, payment sessions, and settlement requests.
 *
 * Endpoints:
 *   GET  /api/health               — liveness probe
 *   POST /api/auth/token           — login / get JWT
 *   POST /api/merchants            — register merchant (protected)
 *   GET  /api/merchants/:id        — fetch merchant
 *   POST /api/payments             — initiate payment session (protected)
 *   GET  /api/payments/:id         — fetch payment session
 *   POST /api/settlements          — trigger settlement (protected)
 *   GET  /api/deployments          — Soroban contract addresses (testnet)
 */

import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import fastifyJwt from '@fastify/jwt';
import crypto from 'crypto';
import { validateEnv } from '@bettapay/validation';
import { 
  CreateMerchantBody, 
  CreatePaymentBody, 
  CreateSettlementBody, 
  AuthTokenBody 
} from '@bettapay/validation';
import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import { createAuthHardening } from './auth-hardening.js';
import { createSettlementClient } from './clients/settlement-client.js';

declare module 'fastify' {
  export interface FastifyInstance {
    authenticate: any;
  }
}

const env = validateEnv(process.env);
const PORT = Number(process.env.PORT ?? '3000');

const fastify = Fastify({ 
  logger: true,
  genReqId: function (req) {
    return (req.headers['x-request-id'] as string) || crypto.randomUUID();
  }
});
const prisma = new PrismaClient();
const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
const authHardening = createAuthHardening(redis);
const settlementClient = createSettlementClient(env.SETTLEMENT_ENGINE_URL);
const allowedOrigins = new Set(env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean));

// Setup plugins
fastify.register(cors, { 
  origin: env.ALLOWED_ORIGINS.split(',').map(o => o.trim()) 
});

fastify.register(fastifyJwt, {
  secret: env.JWT_SECRET,
  sign: {
    expiresIn: env.JWT_EXPIRES_IN
  }
});

// Cookie/browser mutations must prove their origin. Bearer and service-token
// callers are non-browser clients and do not have a browser Origin to check.
fastify.addHook('onRequest', async (request, reply) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return;
  const origin = request.headers.origin;
  const hasCookie = Boolean(request.headers.cookie);
  const hasServerAuth = Boolean(request.headers.authorization?.startsWith('Bearer ') || request.headers['x-service-token']);
  const csrfCheck = request.headers['x-csrf-check'];
  if (origin && !allowedOrigins.has(origin)) {
    return reply.code(403).send({ error: 'Origin is not allowed' });
  }
  if (!origin && !csrfCheck && (!hasServerAuth || hasCookie)) {
    return reply.code(403).send({ error: 'CSRF protection required' });
  }
});

// Authentication hook
fastify.decorate('authenticate', async function (request: FastifyRequest, reply: FastifyReply) {
  try {
    await request.jwtVerify();
    await authHardening.updateAuthIpScore(request.ip, -1);
  } catch (err) {
    await authHardening.updateAuthIpScore(request.ip, 1);
    reply.send(err);
  }
});

// Routes
fastify.get('/api/health', async (request, reply) => {
  return { status: 'healthy', env: env.NODE_ENV };
});

fastify.post('/api/auth/token', async (request, reply) => {
  try {
    const d = AuthTokenBody.parse(request.body);
    const merchant = await prisma.merchant.findUnique({ where: { id: d.merchantId } });
    if (!merchant) return reply.code(404).send({ error: 'Merchant not found' });
    
    // In a real system, you would verify the secret/password here.
    // For this example, we'll just issue a token if the merchant exists.
    const token = fastify.jwt.sign({ merchantId: merchant.id, ownerId: merchant.ownerId });
    return reply.send({ token });
  } catch (error) {
    return reply.code(400).send({ error: 'Invalid request payload' });
  }
});

// Merchants
fastify.post('/api/merchants', { preValidation: [fastify.authenticate] }, async (request, reply) => {
  try {
    const d = CreateMerchantBody.parse(request.body);
    const merchant = await prisma.merchant.create({
      data: {
        id: d.id,
        name: d.name,
        ownerId: d.ownerId || 'unknown',
        settings: d.settings ? JSON.parse(JSON.stringify(d.settings)) : {},
      }
    });
    return reply.code(201).send({ success: true, merchant });
  } catch (error) {
    return reply.code(400).send({ error: 'Invalid request payload' });
  }
});

fastify.get('/api/merchants/:id', async (request, reply) => {
  const { id } = request.params as { id: string };
  const merchant = await prisma.merchant.findUnique({ where: { id } });
  if (!merchant) return reply.code(404).send({ error: 'Merchant not found' });
  return merchant;
});

// Payments
fastify.post('/api/payments', { preValidation: [fastify.authenticate] }, async (request, reply) => {
  try {
    const d = CreatePaymentBody.parse(request.body);
    const asset = await prisma.supportedAsset.findFirst({ where: { asset: d.asset, enabled: true } });
    if (!asset) return reply.code(400).send({ error: 'Asset is not supported or enabled' });
    const merchant = await prisma.merchant.findUnique({ where: { id: d.merchantId } });
    if (!merchant) return reply.code(404).send({ error: 'Merchant not found' });
    if (asset.requiresKyb && merchant.kycStatus !== 'verified') {
      return reply.code(403).send({ error: 'Merchant KYC verification is required for this asset' });
    }
    const idempotencyKey = (request.headers['idempotency-key'] as string | undefined) ?? d.idempotencyKey;
    if (idempotencyKey) {
      const existing = await prisma.payment.findUnique({ where: { idempotencyKey } });
      if (existing) return reply.code(200).send(existing);
    }
    const payment = await prisma.payment.create({
      data: {
        id: 'pay_' + crypto.randomUUID().replace(/-/g, ''),
        merchantId: d.merchantId,
        payerId: d.payerId,
        amount: d.amount,
        asset: d.asset,
        reference: d.reference,
        idempotencyKey,
        status: 'initiated',
      }
    });
    return reply.code(201).send(payment);
  } catch (error) {
    return reply.code(400).send({ error: 'Invalid request payload' });
  }
});

fastify.get('/api/payments/:id', async (request, reply) => {
  const { id } = request.params as { id: string };
  const payment = await prisma.payment.findUnique({ where: { id } });
  if (!payment) return reply.code(404).send({ error: 'Payment not found' });
  return payment;
});

// Settlements
fastify.post('/api/settlements', { preValidation: [fastify.authenticate] }, async (request, reply) => {
  try {
    const d = CreateSettlementBody.parse(request.body);
    const items = d.items
      ? d.items.map(item => ({ merchantId: item.merchantId ?? d.merchantId!, amount: item.amount!, asset: item.asset! }))
      : [{ merchantId: d.merchantId!, amount: d.amount!, asset: d.asset! }];
    const engineResult = d.items
      ? await settlementClient.createBulk(items)
      : await settlementClient.createSingle(items[0]);
    const settlement = await prisma.settlement.create({
      data: {
        id: 'set_' + crypto.randomUUID().replace(/-/g, ''),
        merchantId: items[0].merchantId,
        totalAmount: items.reduce((total, item) => total + Number(item.amount), 0).toFixed(6),
        asset: items[0].asset,
        status: 'pending',
      }
    });
    return reply.code(201).send({ settlement, engine: engineResult });
  } catch (error) {
    return reply.code(400).send({ error: 'Invalid request payload' });
  }
});

fastify.get('/api/deployments', async (request, reply) => {
  return {
    network: env.STELLAR_NETWORK_PASSPHRASE,
    adminAddress: env.ADMIN_ADDRESS,
    contracts: [
      {
        name: 'Settlement contract',
        contractId: env.SETTLEMENT_CONTRACT_ID,
        explorerUrl: `https://lab.stellar.org/r/testnet/contract/${env.SETTLEMENT_CONTRACT_ID}`,
      },
      {
        name: 'Governance contract',
        contractId: env.GOVERNANCE_CONTRACT_ID,
        explorerUrl: `https://lab.stellar.org/r/testnet/contract/${env.GOVERNANCE_CONTRACT_ID}`,
      },
    ],
    updatedAt: new Date().toISOString(),
  };
});

const start = async () => {
  try {
    // Seed admin merchant
    await prisma.merchant.upsert({
      where: { id: env.ADMIN_ADDRESS },
      update: {},
      create: {
        id: env.ADMIN_ADDRESS,
        name: 'BettaPay Merchant LLC',
        ownerId: 'admin-user-001',
        settings: { preferredAsset: 'USDC', autoSettle: true },
        kycStatus: 'verified',
      }
    });
    await prisma.supportedAsset.upsert({
      where: { asset: 'USDC' },
      update: {},
      create: { asset: 'USDC', enabled: true, requiresKyb: false },
    });

    await fastify.listen({ port: PORT, host: '0.0.0.0' });
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};
start();
