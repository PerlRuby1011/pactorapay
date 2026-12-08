/**
 * Read-only: prints tQDAY and tUSD8 balances for the testnet role addresses in .env.aevum.
 *   npm run aevum:balances
 * Reads only *_ADDRESS variables; never touches or prints private keys.
 */
import { createPublicClient, formatEther, getAddress, http, parseAbi } from 'viem';
import { formatUsd8 } from '@proofpay/core';
import { aevumTestnet } from '../src/adapters/chain/chains.ts';

const rpc = process.env.RPC_URL ?? 'https://rpc-test.qday.info';
const token = getAddress(process.env.TOKEN_ADDRESS ?? '0x456569838f1d43009A91ebA4263147Afd7233483');
const client = createPublicClient({ chain: aevumTestnet, transport: http(rpc) });
if ((await client.getChainId()) !== 44005) throw new Error('RPC is not Aevum testnet (44005)');
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

const roles = ['DEPLOYER', 'AGENT', 'BUYER', 'REVIEWER', 'PROVIDER_SIGNER', 'SUPPLIER', 'PROVIDER_PAYMENT'];
console.log('Role              Address                                      tQDAY              tUSD8');
for (const r of roles) {
  const a = process.env[`${r}_ADDRESS`];
  if (!a) continue;
  const addr = getAddress(a);
  const [eth, usd] = await Promise.all([
    client.getBalance({ address: addr }),
    client.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [addr] }),
  ]);
  console.log(`${r.toLowerCase().padEnd(17)} ${addr}   ${formatEther(eth).padEnd(18)} ${formatUsd8(usd)}`);
}
