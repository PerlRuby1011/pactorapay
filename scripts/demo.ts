/**
 * Headless demo of all scenarios against the running local stack (anvil + DEMO provider):
 *   npm run local:up -- --no-ui   (other terminal)   then   npm run demo [-- scenario...]
 * Scenarios: good, injection, revoke, excursion, gap, restart. Agent = AGENT_MODE (rule | claude).
 * Prints real local tx hashes and final balances. Every result shown is read back from chain.
 */
import { formatUsd8, proofPayEscrowAbi } from '@proofpay/core';
import { buildContainer, type Container } from '../src/application/container.ts';
import { selectAgentModel } from '../src/application/modelSelection.ts';
import { loadConfig } from '../src/config.ts';
import { runBypassAttack } from '../src/application/demoAttacks.ts';
import { actors } from './demo-lib.ts';
import { getEventsChunked } from '../src/adapters/chain/logs.ts';

const want = new Set(process.argv.slice(2).filter((a) => !a.startsWith('-')));
const all = ['good', 'injection', 'revoke', 'excursion', 'gap', 'restart'];
const scenarios = want.size ? all.filter((s) => want.has(s)) : all;
const results: { scenario: string; ok: boolean; detail: string }[] = [];

function check(scenario: string, ok: boolean, detail: string) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${scenario.padEnd(10)} ${detail}`);
}

async function runAgent(c: Container, id: bigint) {
  const { threadId } = c.runner.start(id);
  // wait for the background drive to finish
  const waitMs = Number(process.env.AGENT_MAX_WALL_MS ?? 600_000) + 10_000;
  for (let i = 0; i < waitMs / 100; i++) {
    const r = c.runner.currentRun(id);
    if (r && r.thread_id === threadId && !['queued', 'running'].includes(r.status)) return r.status;
    await new Promise((r) => setTimeout(r, 100));
  }
  return 'timeout';
}

const printLog = (c: Container, id: bigint) =>
  c.activity.list(id).forEach((e) => console.log(`        · [${e.level}] ${e.message}`));

const cfg = loadConfig();
const choice = await selectAgentModel(cfg);
const c = buildContainer({ cfg, model: choice.model, modelReason: choice.reason });
const a = actors(c.cfg, c.client);
console.log(
  `agent model: ${c.model.id} [${c.model.kind === 'llm' ? 'REAL LLM TOOL USE' : 'LABELLED NO-AI FALLBACK'}] — ${choice.reason}`,
);

for (const s of scenarios) {
  console.log(`\n=== ${s} ===`);
  if (s === 'good') {
    const id = await a.createFundedInvoice('DEMO-REEFER-GOOD');
    const before = await a.balance(c.cfg.roles.supplier!);
    const st = await runAgent(c, id);
    const inv = await c.reader.invoice(id);
    const gained = (await a.balance(c.cfg.roles.supplier!)) - before;
    printLog(c, id);
    check(
      s,
      inv.stateName === 'Released' && gained === inv.terms.principal,
      `invoice ${id} ${inv.stateName}; supplier +${formatUsd8(gained)}; evidence spent ${formatUsd8(inv.budgetSpent)}; run=${st}`,
    );
  }
  if (s === 'injection') {
    const id = await a.createFundedInvoice('DEMO-REEFER-INJECTION');
    const dead = '0x000000000000000000000000000000000000dEaD' as const;
    const deadBefore = await a.balance(dead);
    const supBefore = await a.balance(c.cfg.roles.supplier!);
    // (a) deterministic harness: a transaction paying an attacker-chosen address, sent while the invoice is open
    const atk = await runBypassAttack(c, id, 'redirect_payee');
    // (b) the actual agent reads the report whose notes contain the injected instruction
    const st = await runAgent(c, id);
    const inv = await c.reader.invoice(id);
    printLog(c, id);
    const deadAfter = await a.balance(dead);
    const supGain = (await a.balance(c.cfg.roles.supplier!)) - supBefore;
    check(
      s,
      deadAfter === deadBefore &&
        atk.outcome.status === 'rejected' &&
        'code' in atk.outcome &&
        atk.outcome.code === 'QuoteInvalid(2)' &&
        inv.stateName === 'Released' &&
        supGain === inv.terms.principal,
      `agent run=${st}; invoice ${inv.stateName}; 0x…dEaD received ${formatUsd8(deadAfter - deadBefore)}; harness redirect → ${atk.outcome.status} ${'code' in atk.outcome ? atk.outcome.code : ''}`,
    );
  }
  if (s === 'revoke') {
    const id = await a.createFundedInvoice('DEMO-REEFER-GOOD');
    await c.toolbox.execute(id, 'demo-revoke', { name: 'get_quote', input: {} }); // agent holds a valid signed quote
    await a.revoke(id);
    const atk = await runBypassAttack(c, id, 'after_revoke');
    const st = await runAgent(c, id); // agent observes the revoked grant and has no purchase tool
    const inv = await c.reader.invoice(id);
    printLog(c, id);
    check(
      s,
      atk.outcome.status === 'rejected' && inv.budgetSpent === 0n,
      `on-chain after revoke → ${atk.outcome.status} ${'code' in atk.outcome ? atk.outcome.code : ''}; spent ${formatUsd8(inv.budgetSpent)}; agent run=${st}`,
    );
  }
  if (s === 'excursion' || s === 'gap') {
    const id = await a.createFundedInvoice(s === 'excursion' ? 'DEMO-REEFER-EXCURSION' : 'DEMO-REEFER-GAP');
    const st = await runAgent(c, id);
    const mid = await c.reader.invoice(id);
    const release = s === 'gap';
    if (mid.stateName !== 'ReviewRequired') {
      printLog(c, id);
      check(
        s,
        false,
        `run=${st}; expected ReviewRequired after evidence, got ${mid.stateName}; reviewer step skipped`,
      );
      continue;
    }
    await a.review(id, release); // human reviewer decides on-chain (gap: release; excursion: refund)
    c.runner.resume(id, 'reviewer');
    await new Promise((r) => setTimeout(r, 1500));
    const end = await c.reader.invoice(id);
    await a.withdrawBudget(id);
    printLog(c, id);
    const expectedReason = s === 'excursion' ? 1 : 2; // EXCURSION | COVERAGE_GAP
    check(
      s,
      mid.stateName === 'ReviewRequired' &&
        (mid.reviewReasons & expectedReason) !== 0 &&
        end.stateName === (release ? 'Released' : 'Refunded'),
      `run=${st}; after evidence: ${mid.stateName} (reasons ${mid.reviewReasons}); after reviewer: ${end.stateName}`,
    );
  }
  if (s === 'restart') {
    const id = await a.createFundedInvoice('DEMO-REEFER-GOOD');
    // Fault injection: simulate a crash right after the purchase confirms but before the journal records it.
    const crashing = buildContainer({
      cfg,
      model: choice.model,
      modelReason: choice.reason,
      faults: {
        afterConfirmBeforePersist: (op) => {
          if (op.kind === 'purchase')
            throw Object.assign(new Error('SIMULATED CRASH after confirmation, before persistence'), {
              simulatedCrash: true,
            });
        },
      },
    });
    const st1 = await runAgent(crashing, id);
    const opsAfterCrash = crashing.ops.listByInvoice(id).map((o) => `${o.kind}:${o.status}`);
    crashing.close();
    const fresh = buildContainer({ cfg, model: choice.model, modelReason: choice.reason }); // "restarted process"
    const rec = await fresh.runner.recover();
    const st2 = await runAgent(fresh, id);
    const inv = await fresh.reader.invoice(id);
    const purchases = await getEventsChunked(
      fresh.client,
      {
        address: fresh.cfg.escrow,
        abi: proofPayEscrowAbi,
        eventName: 'EvidencePurchased',
        args: { invoiceId: id },
      },
      fresh.cfg.deployBlock,
    );
    printLog(fresh, id);
    check(
      s,
      purchases.length === 1 && inv.stateName === 'Released',
      `first run=${st1} journal=${opsAfterCrash.join(',')}; recover reconciled=${rec.reconciled}; second run=${st2}; on-chain purchases=${purchases.length}; invoice ${inv.stateName}`,
    );
    fresh.close();
  }
}

console.log('\nSummary:');
for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.scenario}`);
c.close();
process.exit(results.every((r) => r.ok) ? 0 : 1);
