/**
 * Read-only: prints an invoice's on-chain state and every escrow event for it, with explorer links.
 *   npm run aevum:report -- <invoiceId>
 */
import { createPublicClient, getAddress, http } from 'viem';
import { describeReasons, formatUsd8, proofPayEscrowAbi, proofPayReader } from '@proofpay/core';
import { aevumTestnet } from '../src/adapters/chain/chains.ts';
import { getEventsChunked } from '../src/adapters/chain/logs.ts';

const id = BigInt(process.argv[2] ?? '1');
const escrow = getAddress(process.env.ESCROW_ADDRESS!);
const fromBlock = BigInt(process.env.DEPLOY_BLOCK ?? 0);
const client = createPublicClient({
  chain: aevumTestnet,
  transport: http(process.env.RPC_URL ?? 'https://rpc-test.qday.info'),
});
const inv = await proofPayReader(client, escrow).invoice(id);
console.log(
  `invoice ${id}: ${inv.stateName}  principal ${formatUsd8(inv.terms.principal)}  budget ${formatUsd8(inv.budgetDeposited)} spent ${formatUsd8(inv.budgetSpent)} unused ${formatUsd8(inv.unusedBudget)}`,
);
if (inv.reviewReasons) console.log(`  review reasons: ${describeReasons(inv.reviewReasons).join('; ')}`);
const logs = (await getEventsChunked(
  client as never,
  { address: escrow, abi: proofPayEscrowAbi },
  fromBlock,
)) as unknown as {
  args: Record<string, unknown>;
  eventName: string;
  blockNumber: bigint;
  transactionHash: string;
}[];
for (const l of logs) {
  const args = l.args as Record<string, unknown>;
  if (args.invoiceId !== id) continue;
  const extra =
    'amount' in args
      ? ` ${formatUsd8(args.amount as bigint)} tUSD8`
      : 'price' in args
        ? ` ${formatUsd8(args.price as bigint)} tUSD8`
        : '';
  console.log(
    `  block ${l.blockNumber}  ${l.eventName.padEnd(20)}${extra.padEnd(14)} https://explorer-test.qday.info/tx/${l.transactionHash}`,
  );
}
