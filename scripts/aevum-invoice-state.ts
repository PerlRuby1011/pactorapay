// Read-only: latest (or given) invoice state on the configured chain. npx tsx --env-file=.env.aevum scripts/aevum-invoice-state.ts [id]
import { createPublicClient, getAddress, http } from 'viem';
import { formatUsd8, proofPayReader } from '@proofpay/core';
import { aevumTestnet } from '../src/adapters/chain/chains.ts';

const c = createPublicClient({
  chain: aevumTestnet,
  transport: http(process.env.RPC_URL ?? 'https://rpc-test.qday.info'),
});
const r = proofPayReader(c, getAddress(process.env.ESCROW_ADDRESS!));
const n = process.argv[2] ? BigInt(process.argv[2]) : await r.invoiceCount();
const inv = await r.invoice(n);
console.log(
  `invoice ${n}: ${inv.stateName} | principal ${formatUsd8(inv.terms.principal)} | budget ${formatUsd8(inv.budgetDeposited)} spent ${formatUsd8(inv.budgetSpent)} | grant v${inv.grant.version} agent ${inv.grant.agent}`,
);
console.log(`head ${await c.getBlockNumber()} deployBlock ${process.env.DEPLOY_BLOCK}`);
