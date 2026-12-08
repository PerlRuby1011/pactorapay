import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createWalletClient, hashTypedData, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { challengeMessage, eip712Types, proofPayDomain, proofPayEscrowAbi } from '@proofpay/core';
import { rpc, startStack, type Stack } from './harness.ts';
import { actors } from '../scripts/demo-lib.ts';
import { HttpEvidenceProvider } from '../src/adapters/provider/httpProvider.ts';
import { buildAppServer } from '../services/app/main.ts';
import type { Container } from '../src/application/container.ts';

let S: Stack;
let c: Container;
let A: ReturnType<typeof actors>;

beforeAll(async () => {
  S = await startStack();
  c = S.container();
  A = actors(S.cfg, c.client);
});
afterAll(async () => S?.stop());

const purchasesOnChain = async (id: bigint) =>
  (
    await c.client.getContractEvents({
      address: S.cfg.escrow,
      abi: proofPayEscrowAbi,
      eventName: 'EvidencePurchased',
      args: { invoiceId: id },
      fromBlock: 0n,
    })
  ).length;

async function quoteFor(cc: Container, id: bigint) {
  const r = await cc.toolbox.execute(id, 't', { name: 'get_quote', input: {} });
  expect(r.ok).toBe(true);
  return r.data!.requestId as Hex;
}

describe('canonical encoding', () => {
  it('viem EIP-712 digest equals the contract digest (same domain, same types)', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    await quoteFor(c, id);
    const q = c.evidence.latestQuote(id)!.quote;
    const onchain = await c.client.readContract({
      address: S.cfg.escrow,
      abi: proofPayEscrowAbi,
      functionName: 'quoteDigest',
      args: [q],
    });
    expect(
      hashTypedData({
        domain: proofPayDomain(31337, S.cfg.escrow),
        types: eip712Types,
        primaryType: 'EvidenceQuote',
        message: q,
      }),
    ).toBe(onchain);
  });
});

describe('end-to-end with rule-based fallback (labelled no-LLM)', () => {
  it('missing evidence → quote → bounded purchase → report → release', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    expect(
      await c.runner.drive(id, `t-${id}`, {
        invoiceId: id.toString(),
        threadId: `t-${id}`,
        startedAt: Date.now(),
      }),
    ).toBe('done');
    const inv = await c.reader.invoice(id);
    expect(inv.stateName).toBe('Released');
    expect(inv.budgetSpent).toBe(100_000n);
    expect(await purchasesOnChain(id)).toBe(1);
    // post-quantum attestation present, verified against the pinned key, and committed by the on-chain nonce
    const rep = c.evidence.reportsForInvoice(id)[0]!;
    const { pqVerifyReport } = await import('@proofpay/core');
    expect(rep.payload.pqAttestation?.scheme).toBe('ML-DSA-65');
    expect(
      pqVerifyReport(rep.report, rep.payload.pqAttestation as never, {
        chainId: 31337,
        escrow: S.cfg.escrow,
        pinnedPublicKeyId: S.cfg.pq.pinnedPublicKeyId!,
      }),
    ).toEqual({ ok: true });
    expect(
      c.activity.list(id).some((e) => /post-quantum attestation \(ML-DSA-65\) verified/.test(e.message)),
    ).toBe(true);
  });

  it('PQ policy "required" refuses a report whose attestation is pinned to another key (no repayment, escalation path)', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const { pqKeygen } = await import('@proofpay/core');
    const { generatePrivateKey } = await import('viem/accounts');
    const wrongPin = S.container({
      cfg: {
        ...S.cfg,
        pq: { policy: 'required', pinnedPublicKeyId: pqKeygen(generatePrivateKey()).publicKeyId },
      },
    });
    const rid = await quoteFor(wrongPin, id);
    expect(
      (await wrongPin.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } })).ok,
    ).toBe(true);
    const r = await wrongPin.toolbox.execute(id, 't', { name: 'fetch_report', input: { requestId: rid } });
    expect(r.ok).toBe(false);
    expect(r.summary).toMatch(
      /post-quantum attestation invalid: post-quantum public key is not the pinned provider key/,
    );
    expect(await purchasesOnChain(id)).toBe(1); // paid once, never repaid
  });

  it('review pause/resume re-reads chain and authority; a revoked agent cannot spend after resume', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-EXCURSION');
    const th = `t-rev-${id}`;
    expect(
      await c.runner.drive(id, th, { invoiceId: id.toString(), threadId: th, startedAt: Date.now() }),
    ).toBe('awaiting_review');
    // resume without a reviewer decision: still under review, pauses again, no new operation
    const opsBefore = c.ops.listByInvoice(id).length;
    const { Command } = await import('@langchain/langgraph');
    expect(await c.runner.drive(id, th, new Command({ resume: { by: 'test' } }))).toBe('awaiting_review');
    expect(c.ops.listByInvoice(id).length).toBe(opsBefore);
    // buyer revokes; reviewer asks for more evidence; resumed agent must not spend
    await A.revoke(id);
    await A.reviewer
      .writeContract({
        address: S.cfg.escrow,
        abi: proofPayEscrowAbi,
        functionName: 'reviewerRequestEvidence',
        args: [id],
      })
      .then((h) => c.client.waitForTransactionReceipt({ hash: h }));
    expect(await c.runner.drive(id, th, new Command({ resume: { by: 'reviewer' } }))).toBe('done');
    expect((await c.reader.invoice(id)).budgetSpent).toBe(100_000n);
    expect(await purchasesOnChain(id)).toBe(1);
  });
});

describe('journal and recovery faults', () => {
  it('crash after signing, before broadcast → recovery rebroadcasts the identical tx; exactly one payment', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const crashing = S.container({
      faults: {
        afterSignBeforeBroadcast: () => {
          throw new Error('SIMULATED CRASH before broadcast');
        },
      },
    });
    const rid = await quoteFor(crashing, id);
    await expect(
      crashing.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } }),
    ).rejects.toThrow(/SIMULATED/);
    const op = crashing.ops.get(`purchase:${rid}`)!;
    expect(op.status).toBe('submitted');
    expect(await purchasesOnChain(id)).toBe(0);
    const fresh = S.container();
    const out = await fresh.gateway.settle(op.opKey);
    expect(out.status).toBe('confirmed');
    expect(fresh.ops.get(op.opKey)!.txHash).toBe(op.txHash);
    expect(await purchasesOnChain(id)).toBe(1);
  });

  it('RPC timeout → outcome unknown (not failure); no repurchase offered; later confirms', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const slow = S.container({ receiptTimeoutMs: 800 });
    const rid = await quoteFor(slow, id);
    await rpc(S.rpcUrl, 'evm_setAutomine', [false]);
    try {
      const r = await slow.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } });
      expect(r.control).toBe('pending_chain');
      expect(slow.ops.get(`purchase:${rid}`)!.status).toBe('unknown');
      const sit = await slow.toolbox.observe(id);
      expect(sit.allowedTools).not.toContain('purchase_evidence');
      expect(sit.allowedTools).not.toContain('get_quote');
      await rpc(S.rpcUrl, 'evm_mine');
      expect((await slow.gateway.settle(`purchase:${rid}`)).status).toBe('confirmed');
    } finally {
      await rpc(S.rpcUrl, 'evm_setAutomine', [true]);
    }
    expect(await purchasesOnChain(id)).toBe(1);
  });

  it('dropped transaction → rebroadcast of the same signed tx', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const slow = S.container({ receiptTimeoutMs: 500 });
    const rid = await quoteFor(slow, id);
    await rpc(S.rpcUrl, 'evm_setAutomine', [false]);
    try {
      await slow.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } });
      const op = slow.ops.get(`purchase:${rid}`)!;
      await rpc(S.rpcUrl, 'anvil_dropTransaction', [op.txHash]);
      expect((await slow.gateway.reconcile(op.opKey))!.status).toBe('submitted'); // rebroadcast
      await rpc(S.rpcUrl, 'evm_mine');
      expect((await slow.gateway.settle(op.opKey)).status).toBe('confirmed');
      expect(slow.ops.get(op.opKey)!.txHash).toBe(op.txHash);
    } finally {
      await rpc(S.rpcUrl, 'evm_setAutomine', [true]);
    }
  });

  it('nonce consumed by a different transaction → op failed, nothing paid', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const slow = S.container({ receiptTimeoutMs: 500 });
    const rid = await quoteFor(slow, id);
    await rpc(S.rpcUrl, 'evm_setAutomine', [false]);
    try {
      await slow.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } });
      const op = slow.ops.get(`purchase:${rid}`)!;
      await rpc(S.rpcUrl, 'anvil_dropTransaction', [op.txHash]);
      const agentWallet = createWalletClient({
        account: privateKeyToAccount(S.cfg.secrets.agentKey!),
        chain: foundry,
        transport: http(S.rpcUrl),
      });
      await agentWallet.sendTransaction({
        to: agentWallet.account.address,
        value: 0n,
        nonce: op.nonce!,
        chain: { ...foundry, rpcUrls: { default: { http: [S.rpcUrl] } } },
      });
      await rpc(S.rpcUrl, 'evm_mine');
      const r = await slow.gateway.reconcile(op.opKey);
      expect(r!.status).toBe('failed');
      expect(r!.errorCode).toBe('Dropped');
    } finally {
      await rpc(S.rpcUrl, 'evm_setAutomine', [true]);
    }
    expect(await purchasesOnChain(id)).toBe(0);
  });

  it('simulated reorg removes a confirmed purchase → reconciliation detects it and re-establishes exactly one', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const rid = await quoteFor(c, id);
    const snap = await rpc(S.rpcUrl, 'evm_snapshot');
    const r = await c.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } });
    expect(r.ok).toBe(true);
    await rpc(S.rpcUrl, 'evm_revert', [snap]); // canonical chain no longer has the purchase block
    expect(await purchasesOnChain(id)).toBe(0);
    const after = await c.gateway.reconcile(`purchase:${rid}`);
    expect(['submitted', 'unknown', 'confirmed']).toContain(after!.status);
    expect((await c.gateway.settle(`purchase:${rid}`)).status).toBe('confirmed');
    expect(await purchasesOnChain(id)).toBe(1);
  });
});

describe('concurrency', () => {
  it('two invoices sharing the agent signer purchase concurrently with distinct nonces', async () => {
    const [i1, i2] = [
      await A.createFundedInvoice('DEMO-REEFER-GOOD'),
      await A.createFundedInvoice('DEMO-REEFER-GOOD'),
    ];
    const [r1, r2] = [await quoteFor(c, i1), await quoteFor(c, i2)];
    const [o1, o2] = await Promise.all([
      c.toolbox.execute(i1, 't', { name: 'purchase_evidence', input: { requestId: r1 } }),
      c.toolbox.execute(i2, 't', { name: 'purchase_evidence', input: { requestId: r2 } }),
    ]);
    expect(o1.ok && o2.ok).toBe(true);
    expect(c.ops.get(`purchase:${r1}`)!.nonce).not.toBe(c.ops.get(`purchase:${r2}`)!.nonce);
  });

  it('two workers on the same invoice: the DB lease admits one workflow; one payment', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const w1 = S.container();
    const w2 = S.container();
    const input = (t: string) => ({ invoiceId: id.toString(), threadId: t, startedAt: Date.now() });
    const [s1, s2] = await Promise.all([
      w1.runner.drive(id, 'w1', input('w1')),
      w2.runner.drive(id, 'w2', input('w2')),
    ]);
    expect([s1, s2].sort()).toEqual(['done', 'queued']);
    expect(await purchasesOnChain(id)).toBe(1);
  });
});

describe('provider access control and SSRF boundary', () => {
  it('report requires confirmed payment, the buyer/agent challenge signature, and a fresh nonce; retrieval is idempotent', async () => {
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD');
    const rid = await quoteFor(c, id);
    const http_ = new HttpEvidenceProvider({
      baseUrl: S.cfg.providerUrl,
      audience: S.cfg.providerPublicOrigin,
      chainId: 31337,
      escrow: S.cfg.escrow,
      expectedSigner: async () => S.cfg.roles.providerSigner!,
    });
    const agentSign = (m: string) => c.agent.signMessage({ message: m });
    const unpaid = await http_.fetchReport(id, rid, agentSign);
    expect(unpaid.ok).toBe(false);
    expect(!unpaid.ok && unpaid.reason).toBe('payment_not_confirmed');
    await c.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } });
    const stranger = privateKeyToAccount(S.cfg.localKeys!.attacker!);
    const bad = await http_.fetchReport(id, rid, (m) => stranger.signMessage({ message: m }));
    expect(!bad.ok && bad.reason).toBe('bad_challenge');
    const a1 = await http_.fetchReport(id, rid, agentSign);
    const a2 = await http_.fetchReport(id, rid, agentSign);
    expect(a1.ok && a2.ok).toBe(true);
    expect(a1.ok && a2.ok && a1.report.payload).toEqual(a2.ok && a2.report.payload);
    // explicit nonce replay
    const nonce = randomBytes(16).toString('hex');
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const msg = challengeMessage({
      purpose: 'report-access',
      audience: S.cfg.providerPublicOrigin,
      chainId: 31337,
      contract: S.cfg.escrow,
      invoiceId: id,
      requestId: rid,
      nonce,
      expiresAt,
    });
    const sig = await c.agent.signMessage({ message: msg });
    const url = `${S.cfg.providerUrl}/report?invoiceId=${id}&requestId=${rid}&nonce=${nonce}&expiresAt=${expiresAt}&signature=${sig}`;
    expect((await fetch(url)).status).toBe(200);
    expect((await fetch(url)).status).toBe(401);
  });

  it('provider client refuses redirects (SSRF via redirect to a private address)', async () => {
    const srv = createServer((_req, res) =>
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end(),
    );
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    const p = new HttpEvidenceProvider({
      baseUrl: `http://127.0.0.1:${port}`,
      audience: 'x',
      chainId: 31337,
      escrow: S.cfg.escrow,
      expectedSigner: async () => S.cfg.roles.providerSigner!,
    });
    await expect(p.getQuote(1n, c.agent.address)).rejects.toThrow();
    srv.close();
  });
});

describe('API authorization', () => {
  it('wallet-challenge sessions, per-invoice role checks, origin and CSRF enforcement', async () => {
    const app = await buildAppServer(c);
    const id = await A.createFundedInvoice('DEMO-REEFER-GOOD', { grant: false });
    const login = async (role: string) => {
      const acct = privateKeyToAccount(S.cfg.localKeys![role] as Hex);
      const ch = (
        await app.inject({ method: 'POST', url: '/api/auth/challenge', payload: { address: acct.address } })
      ).json();
      const v = await app.inject({
        method: 'POST',
        url: '/api/auth/verify',
        payload: {
          address: acct.address,
          nonce: ch.nonce,
          signature: await acct.signMessage({ message: ch.message }),
        },
      });
      expect(v.statusCode).toBe(200);
      return { cookie: String(v.headers['set-cookie']).split(';')[0]!, csrf: v.json().csrf as string };
    };
    const run = (h: Record<string, string>) =>
      app.inject({ method: 'POST', url: `/api/invoices/${id}/agent/run`, headers: h, payload: {} });
    expect((await run({})).statusCode).toBe(401);
    const sup = await login('supplier');
    expect((await run({ cookie: sup.cookie, 'x-csrf-token': sup.csrf })).statusCode).toBe(403);
    const buyer = await login('buyer');
    expect((await run({ cookie: buyer.cookie })).statusCode).toBe(403); // missing CSRF
    expect(
      (await run({ cookie: buyer.cookie, 'x-csrf-token': buyer.csrf, origin: 'https://evil.example' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await run({ cookie: buyer.cookie, 'x-csrf-token': buyer.csrf, origin: 'http://127.0.0.1:5173' }))
        .statusCode,
    ).toBe(200);
    // public config never carries key material
    const pub = await app.inject({ method: 'GET', url: '/api/config' });
    const text = pub.body;
    for (const k of Object.values(S.cfg.localKeys!)) expect(text).not.toContain(k.slice(2));
    // The only 32-byte hex value allowed is the published post-quantum public-key id (a hash, not a secret).
    expect(text.replaceAll(S.cfg.pq.pinnedPublicKeyId!, '')).not.toMatch(
      /0x[0-9a-fA-F]{64}|privateKey|mnemonic|sk-ant-|PQ_SEED/,
    );
    expect(text).not.toContain(S.cfg.secrets.providerPqSeed!.slice(2));
    // replayed challenge is refused
    const acct = privateKeyToAccount(S.cfg.localKeys!.buyer as Hex);
    const ch = (
      await app.inject({ method: 'POST', url: '/api/auth/challenge', payload: { address: acct.address } })
    ).json();
    const body = {
      address: acct.address,
      nonce: ch.nonce,
      signature: await acct.signMessage({ message: ch.message }),
    };
    expect((await app.inject({ method: 'POST', url: '/api/auth/verify', payload: body })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: 'POST', url: '/api/auth/verify', payload: body })).statusCode).toBe(
      401,
    );
    // let the background agent run started above finish before teardown
    for (let i = 0; i < 100 && ['queued', 'running'].includes(c.runner.currentRun(id)?.status ?? ''); i++)
      await new Promise((r) => setTimeout(r, 100));
    await app.close();
  });
});
