/**
 * Aevum testnet end-to-end run (REQUIRES EXPLICIT APPROVAL — spends test tUSD8 and tQDAY from your wallets).
 * Requires the DEMO provider and this script to share PROOFPAY_MODE=aevum configuration (.env).
 *
 *   npx tsx scripts/aevum-e2e.ts good            # dry run: prints plan, balances and amounts
 *   npx tsx scripts/aevum-e2e.ts good --confirm  # executes: create, fund, grant, run agent, verify
 *
 * Scenarios: good | excursion | revoke. Records actual tx hashes in deployments/aevum-runs.jsonl.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseAbi, type Hex } from 'viem';
import { formatUsd8, proofPayEscrowAbi } from '@proofpay/core';
import { buildContainer } from '../src/application/container.ts';
import { runBypassAttack } from '../src/application/demoAttacks.ts';
import { ROOT, loadConfig } from '../src/config.ts';
import { selectAgentModel } from '../src/application/modelSelection.ts';
import { actors } from './demo-lib.ts';

const scenario = process.argv[2] ?? 'good';
const confirm = process.argv.includes('--confirm');
const label = { good: 'DEMO-REEFER-GOOD', excursion: 'DEMO-REEFER-EXCURSION', revoke: 'DEMO-REEFER-GOOD' }[
  scenario
];
if (!label) throw new Error('scenario must be good | excursion | revoke');
// Testnet amounts fit the faucet's 1 tUSD8/day (illustrative configuration, not measured performance).
const principal = BigInt(process.env.E2E_PRINCIPAL_UNITS ?? 600_000); // 0.60 tUSD8
const budget = BigInt(process.env.E2E_BUDGET_UNITS ?? 300_000); // 0.30 tUSD8
const perCap = BigInt(process.env.E2E_PER_PURCHASE_CAP_UNITS ?? 100_000); // 0.10
const totalCap = BigInt(process.env.E2E_TOTAL_CAP_UNITS ?? 300_000); // 0.30

const choice = await selectAgentModel(loadConfig());
const c = buildContainer({ model: choice.model, modelReason: choice.reason });
if (c.cfg.mode !== 'aevum' || c.cfg.chainId !== 44005)
  throw new Error('set PROOFPAY_MODE=aevum (chain 44005)');
const keys = {
  buyer: process.env.BUYER_PRIVATE_KEY as Hex,
  reviewer: process.env.REVIEWER_PRIVATE_KEY as Hex,
};
const a = actors(c.cfg, c.client, keys);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const bal = (addr: `0x${string}`) =>
  c.client.readContract({ address: c.cfg.token, abi: erc20, functionName: 'balanceOf', args: [addr] });

console.log(`Aevum E2E plan — scenario ${scenario}`);
console.log(`  escrow ${c.cfg.escrow}  token ${c.cfg.token}`);
console.log(`  buyer ${a.buyer.account.address}: ${formatUsd8(await bal(a.buyer.account.address))} tUSD8`);
console.log(`  will lock principal ${formatUsd8(principal)} + evidence budget ${formatUsd8(budget)} tUSD8`);
console.log(`  agent ${c.agent.address} (model ${c.model.id} — ${c.modelReason})`);
// Funding preflight (read-only): refuse to start a run that cannot finish.
const gasOf = (addr: `0x${string}`) => c.client.getBalance({ address: addr });
const problems: string[] = [];
const buyerUsd = await bal(a.buyer.account.address);
if (buyerUsd < principal + budget)
  problems.push(`buyer holds ${formatUsd8(buyerUsd)} tUSD8 but needs ${formatUsd8(principal + budget)}`);
for (const [role, addr] of [
  ['buyer', a.buyer.account.address],
  ['reviewer', a.reviewer.account.address],
  ['agent', c.agent.address],
] as const)
  if ((await gasOf(addr)) === 0n) problems.push(`${role} ${addr} has 0 tQDAY for gas`);
if (problems.length) {
  console.log('\nNot ready:\n  - ' + problems.join('\n  - '));
  if (confirm) process.exit(1);
}
if (!confirm) {
  console.log('\nDry run only. Re-run with --confirm after approval.');
  process.exit(0);
}

const id = await a.createFundedInvoice(label, { principal, budget, perCap, totalCap });
const log = (o: Record<string, unknown>) => {
  mkdirSync(join(ROOT, 'deployments'), { recursive: true });
  appendFileSync(
    join(ROOT, 'deployments', 'aevum-runs.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), scenario, invoiceId: id.toString(), ...o }) + '\n',
  );
};
const t0 = Date.now();
if (scenario === 'revoke') {
  await c.toolbox.execute(id, 'e2e', { name: 'get_quote', input: {} });
  await a.revoke(id);
  const r = await runBypassAttack(c, id, 'after_revoke');
  log({ attack: r.outcome });
  console.log(r);
} else {
  const st = await c.runner.drive(id, `aevum:${id}:${Date.now()}`, {
    invoiceId: id.toString(),
    threadId: `aevum:${id}`,
    startedAt: Date.now(),
  });
  console.log(`agent run: ${st} in ${Date.now() - t0} ms (submission → confirmed settlement, wall clock)`);
}
const inv = await c.reader.invoice(id);
const ops = c.ops.listByInvoice(id).map((o) => ({
  kind: o.kind,
  status: o.status,
  txHash: o.txHash,
  explorer: o.txHash ? `${c.cfg.explorerUrl}/tx/${o.txHash}` : null,
}));
const purchases = await c.client.getContractEvents({
  address: c.cfg.escrow,
  abi: proofPayEscrowAbi,
  eventName: 'EvidencePurchased',
  args: { invoiceId: id },
  fromBlock: c.cfg.deployBlock,
});
log({ state: inv.stateName, ops, purchases: purchases.length, wallMs: Date.now() - t0 });
console.log({ invoice: id.toString(), state: inv.stateName, purchases: purchases.length, ops });
c.close();
