import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pino from 'pino';
import { Writable } from 'node:stream';
import { proofPayEscrowAbi } from '@proofpay/core';
import { rpc, startStack, type Stack } from './harness.ts';
import { actors } from '../scripts/demo-lib.ts';
import { RuleBasedModel } from '../src/adapters/model/ruleBased.ts';
import { buildProviderServer } from '../services/provider/main.ts';
import type { AgentContext, AgentDecision, AgentModel } from '../src/domain/interfaces.ts';
import type { Hex } from 'viem';

/** Rule-based decisions with an artificial delay, to simulate a slow (CPU-bound) model. TEST ONLY. */
class SlowModel implements AgentModel {
  readonly id = 'rule-based-fallback';
  readonly kind = 'rule' as const;
  readonly label = 'Slow rule-based (test)';
  private inner = new RuleBasedModel();
  constructor(private delayMs: number) {}
  async decide(ctx: AgentContext): Promise<AgentDecision> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    return this.inner.decide(ctx);
  }
}

let S: Stack;
beforeAll(async () => {
  S = await startStack();
});
afterAll(async () => S?.stop());

const purchasesOnChain = async (c: ReturnType<Stack['container']>, id: bigint) =>
  (
    await c.client.getContractEvents({
      address: S.cfg.escrow,
      abi: proofPayEscrowAbi,
      eventName: 'EvidencePurchased',
      args: { invoiceId: id },
      fromBlock: 0n,
    })
  ).length;
const input = (id: bigint, t: string) => ({ invoiceId: id.toString(), threadId: t, startedAt: Date.now() });

describe('review fix 1: automatic recovery re-checks provisional confirmations after a reorg', () => {
  it('runner.recover() (the startup entry point) re-establishes a purchase whose confirmed block was reorged away', async () => {
    const c = S.container();
    const id = await actors(S.cfg, c.client).createFundedInvoice('DEMO-REEFER-GOOD');
    const q = await c.toolbox.execute(id, 't', { name: 'get_quote', input: {} });
    const rid = q.data!.requestId as Hex;
    const snap = await rpc(S.rpcUrl, 'evm_snapshot');
    expect(
      (await c.toolbox.execute(id, 't', { name: 'purchase_evidence', input: { requestId: rid } })).ok,
    ).toBe(true);
    const before = c.ops.get(`purchase:${rid}`)!;
    expect(before.status).toBe('confirmed');
    await rpc(S.rpcUrl, 'evm_revert', [snap]); // the confirming block is no longer canonical
    expect(await purchasesOnChain(c, id)).toBe(0);
    expect(c.ops.listOpen().some((o) => o.opKey === before.opKey)).toBe(false); // invisible to the old recovery

    const r = await c.runner.recover();
    expect(r.provisional).toBeGreaterThanOrEqual(1);
    const after = c.ops.get(`purchase:${rid}`)!;
    expect(after.status).toBe('confirmed');
    expect(after.txHash).toBe(before.txHash); // identical signed transaction, not a second payment
    expect(await purchasesOnChain(c, id)).toBe(1);
    expect(c.activity.list(id).some((e) => e.kind === 'recovery.reorg')).toBe(true);
  });
});

describe('review fix 2: invoice lease is renewed during long runs and lost ownership stops all actions', () => {
  it('a slow run keeps its lease past the TTL; a second worker cannot start on the same invoice', async () => {
    const w1 = S.container({ model: new SlowModel(250), leaseTtlMs: 400, leaseRenewMs: 100 });
    const w2 = S.container({ leaseTtlMs: 400, leaseRenewMs: 100 });
    const id = await actors(S.cfg, w1.client).createFundedInvoice('DEMO-REEFER-GOOD');
    const run1 = w1.runner.drive(id, `slow-${id}`, input(id, `slow-${id}`));
    await new Promise((r) => setTimeout(r, 900)); // longer than the 400 ms TTL: only renewal keeps it
    expect(await w2.runner.drive(id, `second-${id}`, input(id, `second-${id}`))).toBe('queued');
    expect(await run1).toBe('done');
    expect((await w1.reader.invoice(id)).stateName).toBe('Released');
    expect(await purchasesOnChain(w1, id)).toBe(1);
  });

  it('when another worker takes the lease mid-run, the first worker takes no further action', async () => {
    const w1 = S.container({ model: new SlowModel(800), leaseTtlMs: 400, leaseRenewMs: 100 });
    const id = await actors(S.cfg, w1.client).createFundedInvoice('DEMO-REEFER-GOOD');
    const run1 = w1.runner.drive(id, `lost-${id}`, input(id, `lost-${id}`));
    await new Promise((r) => setTimeout(r, 300));
    // Simulate an expired lease taken over by another worker.
    w1.db
      .prepare('UPDATE leases SET owner = ?, expires_at = ? WHERE lease_key LIKE ?')
      .run('other-worker', Date.now() + 60_000, `invoice:%:${id}`);
    expect(await run1).toBe('failed');
    expect(w1.ops.listByInvoice(id)).toHaveLength(0); // the model's first decision was never executed
    expect(w1.evidence.latestQuote(id)).toBeNull();
    expect(w1.activity.list(id).some((e) => e.kind === 'workflow.lease_lost')).toBe(true);
    // the other worker's lease was not released by the first worker
    const row = w1.db.prepare('SELECT owner FROM leases WHERE lease_key LIKE ?').get(`invoice:%:${id}`) as {
      owner: string;
    };
    expect(row.owner).toBe('other-worker');
  });
});

describe('review fix 3: report-access credentials never reach request logs', () => {
  it('provider logs the path only, never the signature, nonce or expiry from the query string', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const { app } = await buildProviderServer({
      cfg: S.cfg,
      dataDir: S.dataDir,
      log: pino({ level: 'info' }, sink),
    });
    const sig = `0x${'ab'.repeat(65)}`;
    const nonce = 'f'.repeat(32);
    await app.inject({
      method: 'GET',
      url: `/report?invoiceId=1&requestId=0x${'cd'.repeat(32)}&nonce=${nonce}&expiresAt=9999999999&signature=${sig}`,
    });
    await app.close();
    const all = lines.join('\n');
    expect(all).toContain('"path":"/report"');
    expect(all).not.toContain(sig.slice(2, 40));
    expect(all).not.toContain(nonce);
    expect(all).not.toContain('signature=');
  });
});
