/**
 * Aevum testnet deployment of ProofPayEscrow (REQUIRES EXPLICIT APPROVAL — spends tQDAY gas).
 *
 *   DEPLOYER_PRIVATE_KEY=$DEPLOYER_PRIVATE_KEY npx tsx scripts/deploy-aevum.ts            # dry run: checks + plan
 *   DEPLOYER_PRIVATE_KEY=$DEPLOYER_PRIVATE_KEY npx tsx scripts/deploy-aevum.ts --confirm  # deploys
 *
 * Never prints keys. Writes deployments/aevum-testnet.json with the actual address and receipt data.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  encodeDeployData,
  formatEther,
  getAddress,
  http,
  parseAbi,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { proofPayEscrowAbi } from '@proofpay/core';
import { proofPayEscrowBytecode } from '../packages/proofpay-core/src/bytecode.ts';
import { aevumTestnet } from '../src/adapters/chain/chains.ts';
import { ROOT } from '../src/config.ts';

const RPC = process.env.RPC_URL ?? 'https://rpc-test.qday.info';
const TOKEN = getAddress(process.env.TOKEN_ADDRESS ?? '0x456569838f1d43009A91ebA4263147Afd7233483');
const key = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
  throw new Error('DEPLOYER_PRIVATE_KEY (dedicated testnet key) is required');
const deployer = privateKeyToAccount(key);
const pauser = getAddress(process.env.PAUSER_ADDRESS ?? deployer.address);

const pub = createPublicClient({ chain: aevumTestnet, transport: http(RPC) });
const chainId = await pub.getChainId();
if (chainId !== 44005) throw new Error(`refusing: RPC chain id ${chainId} is not 44005`);
const code = await pub.getCode({ address: TOKEN });
if (!code || code === '0x') throw new Error('refusing: tUSD8 address has no code');
const erc20 = parseAbi([
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);
const [decimals, symbol] = await Promise.all([
  pub.readContract({ address: TOKEN, abi: erc20, functionName: 'decimals' }),
  pub.readContract({ address: TOKEN, abi: erc20, functionName: 'symbol' }),
]);
if (decimals !== 6) throw new Error(`refusing: token decimals ${decimals} != 6`);
const balance = await pub.getBalance({ address: deployer.address });
// Simulate the exact deployment (bytecode + constructor args) on Aevum before anything is sent.
const deployData = encodeDeployData({
  abi: proofPayEscrowAbi,
  bytecode: proofPayEscrowBytecode,
  args: [TOKEN, pauser],
});
let gasError: string | null = null;
const gas = await pub
  .estimateGas({ account: deployer.address, data: deployData, value: 0n })
  .catch((e: Error) => {
    gasError = e.message.split('\n')[0]!.slice(0, 200);
    return null;
  });
const gasPrice = await pub.getGasPrice();

console.log('ProofPay Aevum deployment plan');
console.log(`  chain           44005 (verified via eth_chainId)`);
console.log(`  token           ${TOKEN} (${symbol}, ${decimals} decimals, has code)`);
console.log(`  deployer        ${deployer.address}  balance ${balance} wei tQDAY`);
console.log(`  pauser          ${pauser} (can pause new activity only; no fund access)`);
console.log(
  gas
    ? `  est. gas        ${gas} @ ${gasPrice} wei ≈ ${formatEther(gas * gasPrice)} tQDAY (simulation succeeded)`
    : `  est. gas        simulation FAILED: ${gasError}`,
);
if (!gas) process.exit(1);

if (!process.argv.includes('--confirm')) {
  console.log('\nDry run only. Re-run with --confirm after approval to deploy.');
  process.exit(0);
}

const wallet = createWalletClient({ account: deployer, chain: aevumTestnet, transport: http(RPC) });
const hash = await wallet.deployContract({
  abi: proofPayEscrowAbi,
  bytecode: proofPayEscrowBytecode,
  args: [TOKEN, pauser],
});
console.log(`  submitted       ${hash}`);
const r = await pub.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 300_000 });
if (r.status !== 'success' || !r.contractAddress) throw new Error(`deployment failed: ${r.status}`);
const escrow = r.contractAddress;
const onchainToken = await pub.readContract({
  address: escrow,
  abi: proofPayEscrowAbi,
  functionName: 'token',
});
const version = await pub.readContract({
  address: escrow,
  abi: proofPayEscrowAbi,
  functionName: 'CONTRACT_VERSION',
});
const block = await pub.getBlock({ blockNumber: r.blockNumber });
const record = {
  network: 'aevum-testnet',
  chainId,
  escrow,
  token: onchainToken,
  pauser,
  contractVersion: Number(version),
  deployTxHash: hash,
  deployBlock: Number(r.blockNumber),
  deployBlockHash: r.blockHash,
  gasUsed: r.gasUsed.toString(),
  deployedAt: new Date(Number(block.timestamp) * 1000).toISOString(),
  explorer: `https://explorer-test.qday.info/address/${escrow}`,
};
mkdirSync(join(ROOT, 'deployments'), { recursive: true });
writeFileSync(join(ROOT, 'deployments', 'aevum-testnet.json'), JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
