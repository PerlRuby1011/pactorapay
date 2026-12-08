/**
 * Splits tQDAY gas from the testnet BUYER wallet to our other dedicated testnet wallets.
 *   npm run aevum:gas              # dry run: shows the plan
 *   npm run aevum:gas -- --confirm # sends (testnet tQDAY only)
 * Reads keys from .env.aevum; never prints them. Skips wallets that already hold at least the target amount.
 */
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  getAddress,
  http,
  parseEther,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { aevumTestnet } from '../src/adapters/chain/chains.ts';

const rpc = process.env.RPC_URL ?? 'https://rpc-test.qday.info';
const confirm = process.argv.includes('--confirm');
const key = process.env.BUYER_PRIVATE_KEY as Hex | undefined;
if (!key) throw new Error('BUYER_PRIVATE_KEY missing (.env.aevum)');
const buyer = privateKeyToAccount(key);

/** target tQDAY per wallet (illustrative; a deploy costs ~0.004 tQDAY at 1 gwei) */
const TARGETS: [string, string][] = [
  ['DEPLOYER_ADDRESS', '0.2'],
  ['AGENT_ADDRESS', '0.2'],
  ['REVIEWER_ADDRESS', '0.1'],
  ['SUPPLIER_ADDRESS', '0.05'],
  ['PROVIDER_PAYMENT_ADDRESS', '0.05'],
];

const pub = createPublicClient({ chain: aevumTestnet, transport: http(rpc) });
if ((await pub.getChainId()) !== 44005) throw new Error('RPC is not Aevum testnet (44005)');
const wallet = createWalletClient({ account: buyer, chain: aevumTestnet, transport: http(rpc) });

let balance = await pub.getBalance({ address: buyer.address });
console.log(`buyer ${buyer.address} holds ${formatEther(balance)} tQDAY`);
for (const [envVar, amount] of TARGETS) {
  const to = process.env[envVar];
  if (!to) continue;
  const addr = getAddress(to);
  const target = parseEther(amount);
  const have = await pub.getBalance({ address: addr });
  if (have >= target) {
    console.log(
      `  ${envVar.replace('_ADDRESS', '').toLowerCase().padEnd(17)} already has ${formatEther(have)}`,
    );
    continue;
  }
  const send = target - have;
  if (send > balance - parseEther('0.05'))
    throw new Error('buyer would drop below 0.05 tQDAY reserve; aborting');
  if (!confirm) {
    console.log(
      `  ${envVar.replace('_ADDRESS', '').toLowerCase().padEnd(17)} would receive ${formatEther(send)} tQDAY → ${addr}`,
    );
    balance -= send;
    continue;
  }
  const hash = await wallet.sendTransaction({ to: addr, value: send });
  const r = await pub.waitForTransactionReceipt({ hash, confirmations: 2 });
  balance = await pub.getBalance({ address: buyer.address });
  console.log(
    `  sent ${formatEther(send)} tQDAY to ${addr}: ${r.status} https://explorer-test.qday.info/tx/${hash}`,
  );
}
if (!confirm)
  console.log(
    `\nDry run only (buyer would keep ~${formatEther(balance)} tQDAY). Re-run with --confirm to send.`,
  );
