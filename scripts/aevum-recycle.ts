/**
 * Moves tUSD8 that demo scenarios paid to OUR OWN testnet supplier/provider-payment wallets back to the buyer,
 * so the faucet's 1 tUSD8/day can be reused across scenarios. Testnet only.
 *
 *   npm run aevum:recycle              # dry run: shows balances and planned transfers
 *   npm run aevum:recycle -- --confirm # sends (spends a little tQDAY gas from those two wallets)
 *
 * Reads keys from .env.aevum; never prints them.
 */
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { formatUsd8 } from '@proofpay/core';
import { aevumTestnet } from '../src/adapters/chain/chains.ts';

const rpc = process.env.RPC_URL ?? 'https://rpc-test.qday.info';
const token = getAddress(process.env.TOKEN_ADDRESS ?? '0x456569838f1d43009A91ebA4263147Afd7233483');
const buyer = process.env.BUYER_ADDRESS;
if (!buyer) throw new Error('BUYER_ADDRESS missing (.env.aevum)');
const confirm = process.argv.includes('--confirm');

const pub = createPublicClient({ chain: aevumTestnet, transport: http(rpc) });
if ((await pub.getChainId()) !== 44005) throw new Error('RPC is not Aevum testnet (44005)');
const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)',
]);

for (const role of ['SUPPLIER', 'PROVIDER_PAYMENT']) {
  const key = process.env[`${role}_PRIVATE_KEY`] as Hex | undefined;
  if (!key) continue;
  const acct = privateKeyToAccount(key);
  const [amount, gas] = await Promise.all([
    pub.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [acct.address] }),
    pub.getBalance({ address: acct.address }),
  ]);
  console.log(
    `${role.toLowerCase().padEnd(17)} ${acct.address}  ${formatUsd8(amount)} tUSD8, ${gas} wei tQDAY`,
  );
  if (amount === 0n) continue;
  if (gas === 0n) {
    console.log('  → skipped: needs a little tQDAY for gas');
    continue;
  }
  if (!confirm) {
    console.log(`  → would send ${formatUsd8(amount)} tUSD8 to buyer ${getAddress(buyer)}`);
    continue;
  }
  const w = createWalletClient({ account: acct, chain: aevumTestnet, transport: http(rpc) });
  const hash = await w.writeContract({
    address: token,
    abi: erc20,
    functionName: 'transfer',
    args: [getAddress(buyer), amount],
  });
  const r = await pub.waitForTransactionReceipt({ hash, confirmations: 2 });
  console.log(`  → sent ${formatUsd8(amount)} tUSD8: ${r.status} https://explorer-test.qday.info/tx/${hash}`);
}
if (!confirm) console.log('\nDry run only. Re-run with --confirm to send.');
