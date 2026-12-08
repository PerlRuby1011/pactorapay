import { isMain } from '../../src/util/isMain.ts';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { join } from 'node:path';
import { createPublicClient, http, getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { pqKeygen } from '@proofpay/core';
import { z } from 'zod';
import { DATA_DIR, loadConfig, type Config } from '../../src/config.ts';
import { bindScope, openDb } from '../../src/adapters/db/sqlite.ts';
import { chainFor } from '../../src/adapters/chain/chains.ts';
import { logger, type Logger } from '../../src/logger.ts';
import { DemoProvider, ProviderError } from './provider.ts';
import {
  RATE,
  registerAdmissionControl,
  registerSafeRequestLogging,
  registerSecurityHeaders,
} from '../../src/adapters/http/hardening.ts';

export async function buildProviderServer(opts: { cfg?: Config; dataDir?: string; log?: Logger } = {}) {
  const cfg = opts.cfg ?? loadConfig();
  const key = cfg.secrets.providerSignerKey;
  if (!key) throw new Error('provider signer key missing (PROVIDER_SIGNER_PRIVATE_KEY or local.json)');
  const paymentAddress = cfg.roles.provider;
  if (!paymentAddress) throw new Error('provider payment address missing (PROVIDER_PAYMENT_ADDRESS)');
  const client = createPublicClient({
    chain: chainFor(cfg),
    transport: http(cfg.rpcUrl, { timeout: 15_000, retryCount: 2 }),
  });
  const db = openDb(join(opts.dataDir ?? DATA_DIR, 'provider.db'), { appSchema: false });
  bindScope(db, `${cfg.chainId}:${cfg.escrow}`);
  const provider = new DemoProvider({
    db,
    client,
    chainId: cfg.chainId,
    escrow: cfg.escrow,
    deployBlock: cfg.deployBlock,
    signer: privateKeyToAccount(key),
    paymentAddress: getAddress(paymentAddress),
    priceUnits: BigInt(process.env.PROVIDER_PRICE_UNITS ?? 100_000),
    pqSeed: cfg.secrets.providerPqSeed,
    confirmations: cfg.confirmations,
    audience: cfg.providerPublicOrigin,
  });

  const app = Fastify({
    loggerInstance: (opts.log ?? logger).child({ svc: 'provider' }),
    bodyLimit: 8 * 1024,
    disableRequestLogging: true,
    trustProxy: false,
  });
  await app.register(rateLimit, { max: 60, timeWindow: '1 minute' });
  registerSecurityHeaders(app);
  registerSafeRequestLogging(app);
  registerAdmissionControl(app, {
    maxInFlight: Number(process.env.PROVIDER_MAX_IN_FLIGHT ?? 32),
    retryAfterSec: 2,
    exempt: (req) => req.url === '/health' || req.url === '/ready',
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ProviderError)
      return reply.code(err.status).send({ error: err.code, message: err.message, demo: true });
    if (err instanceof z.ZodError)
      return reply.code(400).send({ error: 'bad_request', message: 'invalid parameters' });
    if ((err as { statusCode?: number }).statusCode === 429)
      return reply.code(429).send({ error: 'rate_limited' });
    app.log.error({ err: { message: (err as Error).message } }, 'provider error');
    return reply.code(500).send({ error: 'internal' });
  });

  app.get('/health', async () => ({ ok: true, service: 'proofpay-demo-provider', demo: true }));
  // Public ML-DSA-65 key (clients must still pin its id out of band; fetching it here proves nothing alone).
  const pqPublic = cfg.secrets.providerPqSeed ? pqKeygen(cfg.secrets.providerPqSeed) : null;
  if (pqPublic)
    app.log.info({ pqPublicKeyId: pqPublic.publicKeyId }, 'post-quantum attestation enabled (ML-DSA-65)');
  app.get('/pq-public-key', async (_req, reply) =>
    pqPublic
      ? { scheme: 'ML-DSA-65', publicKey: pqPublic.publicKey, publicKeyId: pqPublic.publicKeyId }
      : reply.code(404).send({ error: 'pq_disabled' }),
  );
  app.get('/ready', async () => {
    const id = await client.getChainId();
    return {
      ok: id === cfg.chainId,
      chainId: id,
      escrow: cfg.escrow,
      signer: privateKeyToAccount(key).address,
    };
  });

  const QuoteQ = z
    .object({ invoiceId: z.string().regex(/^\d{1,30}$/), agent: z.string().regex(/^0x[0-9a-fA-F]{40}$/) })
    .strict();
  app.get('/quote', { config: RATE.providerQuote }, async (req) => {
    const q = QuoteQ.parse(req.query);
    return provider.quote(BigInt(q.invoiceId), getAddress(q.agent));
  });

  const ReportQ = z
    .object({
      invoiceId: z.string().regex(/^\d{1,30}$/),
      requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      nonce: z.string().regex(/^[0-9a-f]{32}$/),
      expiresAt: z.string().regex(/^\d{1,12}$/),
      signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
    })
    .strict();
  app.get('/report', { config: RATE.providerReport }, async (req) => {
    const q = ReportQ.parse(req.query);
    return provider.report({
      invoiceId: BigInt(q.invoiceId),
      requestId: q.requestId as Hex,
      nonce: q.nonce,
      expiresAt: Number(q.expiresAt),
      signature: q.signature as Hex,
    });
  });

  app.addHook('onClose', async () => db.close());
  return { app, cfg };
}

if (isMain(import.meta.url)) {
  process.env.PROOFPAY_SERVICE = 'provider';
  const { app, cfg } = await buildProviderServer();
  await app.listen({ host: process.env.PROVIDER_HOST ?? '127.0.0.1', port: cfg.providerPort });
}
