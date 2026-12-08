import { isMain } from '../../src/util/isMain.ts';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { createHash, randomBytes } from 'node:crypto';
import { getAddress, verifyMessage, type Address, type Hex } from 'viem';
import { z } from 'zod';
import {
  FinalReason,
  challengeMessage,
  describeReasons,
  formatUsd8,
  labelId,
  proofPayEscrowAbi,
  reportToWire,
  pqVerifyReport,
  type PqAttestation,
} from '@proofpay/core';
import type { StoredReport } from '../../src/domain/types.ts';
import { runBypassAttack } from '../../src/application/demoAttacks.ts';
import { buildContainer, type Container } from '../../src/application/container.ts';
import { getEventsChunked } from '../../src/adapters/chain/logs.ts';
import {
  API_SECURITY_HEADERS,
  ConnectionLimiter,
  RATE,
  TtlCache,
  registerAdmissionControl,
  registerSafeRequestLogging,
  registerSecurityHeaders,
} from '../../src/adapters/http/hardening.ts';
import { explorerAddr, explorerTx, loadConfig } from '../../src/config.ts';
import { selectAgentModel } from '../../src/application/modelSelection.ts';
import { loadShipments } from '../provider/fixtures.ts';

const json = (v: unknown) =>
  JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Re-verifies a stored report's ML-DSA-65 attestation against the pinned key (never trusts the stored verdict). */
function pqStatusFor(cfg: Container['cfg'], r: StoredReport) {
  const att = r.payload.pqAttestation;
  if (!att) return { status: 'absent' as const, scheme: null, publicKeyId: null };
  if (!cfg.pq.pinnedPublicKeyId)
    return { status: 'not-pinned' as const, scheme: att.scheme, publicKeyId: att.publicKeyId };
  const v = pqVerifyReport(r.report, att as PqAttestation, {
    chainId: cfg.chainId,
    escrow: cfg.escrow,
    pinnedPublicKeyId: cfg.pq.pinnedPublicKeyId,
  });
  return {
    status: v.ok ? ('verified' as const) : ('invalid' as const),
    scheme: att.scheme,
    publicKeyId: att.publicKeyId,
    ...(v.ok ? {} : { reason: v.reason }),
  };
}

export async function buildAppServer(c: Container = buildContainer()) {
  const { cfg, db, reader, activity, runner, ops, evidence, client } = c;
  const pqStatus = (r: StoredReport) => pqStatusFor(cfg, r);
  const app = Fastify({
    loggerInstance: c.log,
    bodyLimit: 16 * 1024,
    connectionTimeout: 30_000,
    disableRequestLogging: true,
  });
  // Global per-IP ceiling; stricter per-route limits below (RATE.*).
  await app.register(rateLimit, { max: 240, timeWindow: '1 minute' });
  registerSecurityHeaders(app);
  registerSafeRequestLogging(app);
  // Waiting room: bounded concurrent requests; overflow gets 503 + Retry-After (UI retries automatically).
  const admission = registerAdmissionControl(app, {
    maxInFlight: Number(process.env.APP_MAX_IN_FLIGHT ?? 64),
    retryAfterSec: 2,
    exempt: (req) => req.url === '/health' || req.url === '/ready' || /\/events(\?|$)/.test(req.url),
  });
  const streams = new ConnectionLimiter(
    Number(process.env.SSE_MAX_PER_CLIENT ?? 5),
    Number(process.env.SSE_MAX_TOTAL ?? 200),
  );
  // Chain-heavy reads are cached briefly with single-flight so bursts cost one RPC round trip.
  const listCache = new TtlCache<unknown>(3_000);
  const detailCache = new TtlCache<unknown>(1_500);

  // ---- origin / CSRF guard for state-changing requests (UI is served same-origin via the Vite proxy)
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    const origin = req.headers.origin;
    if (origin && !cfg.allowedOrigins.includes(origin))
      return reply.code(403).send({ error: 'origin_not_allowed' });
  });

  // ---- sessions: wallet challenge signature → HttpOnly SameSite=Strict cookie + CSRF token
  const sessionOf = (req: FastifyRequest): { address: Address; csrf: string } | null => {
    const m = /(?:^|;\s*)pp_session=([a-f0-9]{64})/.exec(req.headers.cookie ?? '');
    if (!m) return null;
    const row = db
      .prepare('SELECT address, csrf, expires_at FROM sessions WHERE token_hash = ?')
      .get(sha(m[1]!)) as { address: string; csrf: string; expires_at: number } | undefined;
    if (!row || row.expires_at < Date.now()) return null;
    return { address: getAddress(row.address), csrf: row.csrf };
  };
  const requireSession = (req: FastifyRequest, reply: FastifyReply) => {
    const s = sessionOf(req);
    if (!s) {
      reply
        .code(401)
        .send({ error: 'not_signed_in', message: 'Sign the ProofPay challenge with your wallet first' });
      return null;
    }
    if (req.method !== 'GET' && req.headers['x-csrf-token'] !== s.csrf) {
      reply.code(403).send({ error: 'csrf' });
      return null;
    }
    return s;
  };

  app.post('/api/auth/challenge', { config: RATE.auth }, async (req) => {
    const { address } = z
      .object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) })
      .strict()
      .parse(req.body);
    const nonce = randomBytes(16).toString('hex');
    const expiresAt = Math.floor(Date.now() / 1000) + 300;
    db.prepare('INSERT INTO auth_challenges (nonce, address, expires_at) VALUES (?, ?, ?)').run(
      nonce,
      getAddress(address),
      expiresAt,
    );
    return {
      nonce,
      expiresAt,
      message: challengeMessage({
        purpose: 'api-session',
        audience: 'proofpay-app',
        chainId: cfg.chainId,
        contract: cfg.escrow,
        nonce,
        expiresAt,
      }),
    };
  });

  app.post('/api/auth/verify', { config: RATE.auth }, async (req, reply) => {
    const b = z
      .object({
        address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
        nonce: z.string().regex(/^[0-9a-f]{32}$/),
        signature: z.string().regex(/^0x[0-9a-fA-F]+$/),
      })
      .strict()
      .parse(req.body);
    const ch = db.prepare('SELECT * FROM auth_challenges WHERE nonce = ?').get(b.nonce) as
      { address: string; expires_at: number; used: number } | undefined;
    if (
      !ch ||
      ch.used ||
      ch.expires_at < Date.now() / 1000 ||
      getAddress(ch.address) !== getAddress(b.address)
    )
      return reply.code(401).send({ error: 'bad_challenge' });
    const message = challengeMessage({
      purpose: 'api-session',
      audience: 'proofpay-app',
      chainId: cfg.chainId,
      contract: cfg.escrow,
      nonce: b.nonce,
      expiresAt: ch.expires_at,
    });
    if (!(await verifyMessage({ address: getAddress(b.address), message, signature: b.signature as Hex })))
      return reply.code(401).send({ error: 'bad_signature' });
    db.prepare('UPDATE auth_challenges SET used = 1 WHERE nonce = ?').run(b.nonce);
    const token = randomBytes(32).toString('hex');
    const csrf = randomBytes(16).toString('hex');
    db.prepare('INSERT INTO sessions (token_hash, address, csrf, expires_at) VALUES (?, ?, ?, ?)').run(
      sha(token),
      getAddress(b.address),
      csrf,
      Date.now() + 8 * 3600_000,
    );
    reply.header(
      'set-cookie',
      `pp_session=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=28800${cfg.mode === 'aevum' ? '; Secure' : ''}`,
    );
    return { address: getAddress(b.address), csrf };
  });

  app.get('/api/auth/me', async (req) => {
    const s = sessionOf(req);
    return s ? { address: s.address, csrf: s.csrf } : { address: null };
  });

  // ---- public config (no secrets)
  app.get('/api/config', async () =>
    json({
      mode: cfg.mode,
      chainId: cfg.chainId,
      rpcUrl: cfg.mode === 'local' ? '/rpc' : cfg.rpcUrl,
      explorerUrl: cfg.explorerUrl,
      escrow: cfg.escrow,
      token: cfg.token,
      tokenIsMock: cfg.tokenIsMock,
      tokenSymbol: cfg.tokenIsMock ? 'mUSD8 (local mock)' : 'tUSD8',
      agentMode: cfg.agentMode,
      agentModel: c.model.id,
      agentModelKind: c.model.kind,
      agentModelLabel: c.model.label,
      agentModelReason: c.modelReason,
      agent: c.agent.address,
      roles: cfg.roles,
      postQuantum: { policy: cfg.pq.policy, pinnedPublicKeyId: cfg.pq.pinnedPublicKeyId ?? null },
      demoAttacks: cfg.mode === 'local' || process.env.DEMO_ATTACKS === '1',
      warning:
        cfg.mode === 'local'
          ? 'LOCAL DEVELOPMENT CHAIN. Accounts are generated local-only keys; tokens are a worthless mock.'
          : null,
    }),
  );

  app.get('/api/shipments', async () =>
    loadShipments().map((s) => ({
      label: s.label,
      shipmentId: labelId(s.label),
      scenario: s.scenario,
      description: s.description,
      demo: true,
    })),
  );

  app.get('/health', async () => ({
    ok: true,
    inFlight: admission.inFlight(),
    streams: streams.size,
    agentQueue: runner.queueDepth(),
  }));
  app.get('/ready', async (_req, reply) => {
    try {
      const id = await client.getChainId();
      const code = await client.getCode({ address: cfg.escrow });
      const ok = id === cfg.chainId && !!code && code !== '0x';
      return reply.code(ok ? 200 : 503).send({ ok, chainId: id, escrowDeployed: !!code && code !== '0x' });
    } catch (e) {
      return reply.code(503).send({ ok: false, error: (e as Error).message.slice(0, 120) });
    }
  });

  // ---- invoices
  const idParam = z.object({ id: z.string().regex(/^\d{1,20}$/) });

  app.get('/api/invoices', { config: RATE.chainList }, async () =>
    listCache.get('invoices', async () => {
      const n = await reader.invoiceCount();
      const ids: bigint[] = [];
      for (let i = n; i >= 1n && ids.length < 50; i--) ids.push(i);
      const views = await Promise.all(ids.map((i) => reader.invoice(i)));
      return json(
        views.map((v) => ({
          id: v.id,
          state: v.stateName,
          buyer: v.buyer,
          principal: formatUsd8(v.terms.principal),
          shipmentId: v.terms.shipmentId,
        })),
      );
    }),
  );

  app.get('/api/invoices/:id', { config: RATE.chainDetail }, async (req) => {
    const id = BigInt(idParam.parse(req.params).id);
    return detailCache.get(`invoice:${id}`, () => invoiceDetail(id));
  });

  const invoiceDetail = async (id: bigint) => {
    const inv = await reader.invoice(id);
    const [block, reviewDeadline, finalizedBlock] = await Promise.all([
      client.getBlock(),
      reader.reviewDeadline(id),
      client
        .getBlock({ blockTag: 'finalized' })
        .then((b) => b.number)
        .catch(() => null),
    ]);
    const shipment = loadShipments().find(
      (s) => labelId(s.label).toLowerCase() === inv.terms.shipmentId.toLowerCase(),
    );
    const opList = ops.listByInvoice(id).map((o) => ({
      ...o,
      rawTx: undefined,
      explorer: o.txHash ? explorerTx(cfg, o.txHash) : null,
      // Sequencer confirmation vs L1-backed finality are reported separately (docs/OPERATIONS.md).
      finalized:
        o.status === 'confirmed' && o.blockNumber !== null && finalizedBlock !== null
          ? o.blockNumber <= finalizedBlock
          : false,
    }));
    const reports = evidence.reportsForInvoice(id).map((r) => ({
      requestId: r.requestId,
      observedMinTenthsC: r.report.observedMinTenthsC,
      observedMaxTenthsC: r.report.observedMaxTenthsC,
      coverageStart: r.report.coverageStart,
      coverageEnd: r.report.coverageEnd,
      issuedAt: r.report.issuedAt,
      rawDataHash: r.report.rawDataHash,
      fetchedAt: r.fetchedAt,
      postQuantum: pqStatus(r).status,
    }));
    const finalEvents = (await getEventsChunked(
      client,
      { address: cfg.escrow, abi: proofPayEscrowAbi, eventName: 'Released', args: { invoiceId: id } },
      cfg.deployBlock,
    )) as unknown as {
      eventName: string;
      transactionHash: Hex;
      args: { amount: bigint; finalReason: number };
    }[];
    const refundEvents = (await getEventsChunked(
      client,
      { address: cfg.escrow, abi: proofPayEscrowAbi, eventName: 'Refunded', args: { invoiceId: id } },
      cfg.deployBlock,
    )) as unknown as {
      eventName: string;
      transactionHash: Hex;
      args: { amount: bigint; finalReason: number };
    }[];
    const fin = finalEvents[0] ?? refundEvents[0];
    return json({
      invoice: inv,
      chainTime: block.timestamp,
      headBlock: block.number,
      finalizedBlock,
      reviewDeadline,
      reviewReasons: describeReasons(inv.reviewReasons),
      shipment: shipment
        ? {
            label: shipment.label,
            scenario: shipment.scenario,
            description: shipment.description,
            demo: true,
          }
        : null,
      operations: opList,
      reports,
      latestQuote: evidence.latestQuote(id),
      run: (() => {
        const r = runner.currentRun(id);
        return r ? { ...r, queuePosition: runner.queuePosition(r.thread_id) } : null;
      })(),
      runs: runner.runStats(id),
      final: fin
        ? {
            kind: fin.eventName,
            amount: fin.args.amount,
            reason: FinalReason[fin.args.finalReason as keyof typeof FinalReason] ?? '',
            txHash: fin.transactionHash,
            explorer: explorerTx(cfg, fin.transactionHash),
          }
        : null,
      links: { escrow: explorerAddr(cfg, cfg.escrow) },
    });
  };

  app.get('/api/invoices/:id/activity', async (req) => {
    const id = BigInt(idParam.parse(req.params).id);
    const after = Number((req.query as { after?: string }).after ?? 0);
    return json(activity.list(id, after));
  });

  // Server-sent events: backlog + live activity for one invoice.
  app.get('/api/invoices/:id/events', { config: RATE.stream }, (req, reply) => {
    const id = BigInt(idParam.parse(req.params).id);
    const release = streams.tryAcquire(req.ip);
    if (!release) {
      reply.header('retry-after', '10');
      return reply
        .code(429)
        .send({ error: 'too_many_streams', message: 'Too many live connections; retry shortly.' });
    }
    reply.raw.writeHead(200, {
      ...API_SECURITY_HEADERS,
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const send = (e: unknown) => reply.raw.write(`data: ${JSON.stringify(json(e))}\n\n`);
    const after = Number((req.query as { after?: string }).after ?? 0);
    for (const e of activity.list(id, after)) send(e);
    const unsub = activity.subscribe((e) => {
      if (e.invoiceId === id) send(e);
    });
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      unsub();
      clearInterval(ping);
      release();
    });
  });

  // Full report for human review (buyer or reviewer only).
  app.get('/api/invoices/:id/reports/:requestId', { config: RATE.report }, async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    const p = z
      .object({ id: z.string().regex(/^\d{1,20}$/), requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/) })
      .parse(req.params);
    const inv = await reader.invoice(BigInt(p.id));
    if (s.address !== getAddress(inv.buyer) && s.address !== getAddress(inv.terms.reviewer))
      return reply.code(403).send({ error: 'forbidden' });
    const r = evidence.getReport(p.requestId as Hex);
    if (!r || r.invoiceId !== inv.id) return reply.code(404).send({ error: 'not_found' });
    return json({
      report: reportToWire(r.report),
      signature: r.signature,
      readings: r.payload.rawLog.readings,
      notes_untrusted: r.payload.notes,
      postQuantum: pqStatus(r),
      demo: true,
    });
  });

  app.post('/api/invoices/:id/agent/run', { config: RATE.agent }, async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    const id = BigInt(idParam.parse(req.params).id);
    const inv = await reader.invoice(id);
    if (s.address !== getAddress(inv.buyer))
      return reply.code(403).send({ error: 'only the invoice buyer can start the agent' });
    return runner.start(id);
  });

  app.post('/api/invoices/:id/agent/resume', { config: RATE.agent }, async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    const id = BigInt(idParam.parse(req.params).id);
    const inv = await reader.invoice(id);
    if (s.address !== getAddress(inv.buyer) && s.address !== getAddress(inv.terms.reviewer))
      return reply.code(403).send({ error: 'forbidden' });
    return runner.resume(id, s.address === getAddress(inv.terms.reviewer) ? 'reviewer' : 'buyer');
  });

  // ---- DEMO attack harness. Deterministic; bypasses off-chain guards on purpose to show the contract rejects.
  app.post('/api/invoices/:id/demo/bypass', { config: RATE.attack }, async (req, reply) => {
    if (!(cfg.mode === 'local' || process.env.DEMO_ATTACKS === '1'))
      return reply.code(404).send({ error: 'disabled' });
    const s = requireSession(req, reply);
    if (!s) return;
    const id = BigInt(idParam.parse(req.params).id);
    const { attack } = z
      .object({ attack: z.enum(['redirect_payee', 'after_revoke']) })
      .strict()
      .parse(req.body);
    const inv = await reader.invoice(id);
    if (s.address !== getAddress(inv.buyer)) return reply.code(403).send({ error: 'forbidden' });
    return json(await runBypassAttack(c, id, attack));
  });

  return app;
}

if (isMain(import.meta.url)) {
  process.env.PROOFPAY_SERVICE = 'app';
  const cfg0 = loadConfig();
  const choice = await selectAgentModel(cfg0);
  const c = buildContainer({ cfg: cfg0, model: choice.model, modelReason: choice.reason });
  c.log.info(
    { model: choice.model.id, kind: choice.model.kind, reason: choice.reason },
    'agent model selected',
  );
  const app = await buildAppServer(c);
  await app.listen({ host: process.env.APP_HOST ?? '127.0.0.1', port: c.cfg.appPort });
  const r = await c.runner.recover();
  c.log.info(r, 'startup recovery complete');
  // Periodic reorg safety net for confirmations that are not yet final.
  const timer = setInterval(
    () => {
      c.runner
        .reconcileProvisional()
        .catch((e) => c.log.warn({ err: (e as Error).message }, 'reorg check failed'));
    },
    Number(process.env.REORG_CHECK_MS ?? 60_000),
  );
  timer.unref();
}
