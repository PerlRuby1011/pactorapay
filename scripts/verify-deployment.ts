// Read-only verification of the recorded Aevum deployment (deployments/aevum-testnet.json). npm run aevum:verify
import { createPublicClient, http, hashTypedData, keccak256, toHex } from 'viem';
import { proofPayEscrowAbi, proofPayDomain, QUOTE_TYPE_STRING, REPORT_TYPE_STRING } from '@proofpay/core';
import { aevumTestnet } from '../src/adapters/chain/chains.ts';
import fs from 'node:fs';
const d = JSON.parse(fs.readFileSync(new URL('../deployments/aevum-testnet.json', import.meta.url), 'utf8'));
const c = createPublicClient({ chain: aevumTestnet, transport: http('https://rpc-test.qday.info') });
const a = d.escrow as `0x${string}`;
const r = (functionName: string, args: unknown[] = []) =>
  c.readContract({
    address: a,
    abi: proofPayEscrowAbi,
    functionName: functionName as never,
    args: args as never,
  });
const receipt = await c.getTransactionReceipt({ hash: d.deployTxHash });
const code = await c.getCode({ address: a });
const checks: [string, boolean, string][] = [
  [
    'receipt status success, contractAddress matches',
    receipt.status === 'success' && receipt.contractAddress?.toLowerCase() === a.toLowerCase(),
    `${receipt.status} block ${receipt.blockNumber}`,
  ],
  ['runtime code present', !!code && code.length > 2, `${(code!.length - 2) / 2} bytes`],
  [
    'token() is tUSD8',
    ((await r('token')) as string).toLowerCase() === d.token.toLowerCase(),
    (await r('token')) as string,
  ],
  [
    'owner() (pauser) is deployer',
    ((await r('owner')) as string).toLowerCase() === d.pauser.toLowerCase(),
    (await r('owner')) as string,
  ],
  ['CONTRACT_VERSION == 1', (await r('CONTRACT_VERSION')) === 1n, String(await r('CONTRACT_VERSION'))],
  [
    'invoiceCount == 0, liabilities == 0, solvent',
    (await r('invoiceCount')) === 0n &&
      (await r('totalLiabilities')) === 0n &&
      (await r('isSolvent')) === true,
    'fresh',
  ],
  ['not paused', (await r('paused')) === false, 'unpaused'],
  [
    'quote typehash matches canonical string',
    (await r('quoteTypehash')) === keccak256(toHex(QUOTE_TYPE_STRING)),
    'ok',
  ],
  [
    'report typehash matches canonical string',
    (await r('reportTypehash')) === keccak256(toHex(REPORT_TYPE_STRING)),
    'ok',
  ],
];
// EIP-712 domain binds chain 44005 + this address: client digest must equal contract digest
const q = {
  invoiceId: 1n,
  shipmentId: keccak256(toHex('x')),
  evidenceType: keccak256(toHex('y')),
  provider: d.pauser,
  signer: d.pauser,
  agent: d.pauser,
  grantVersion: 1,
  price: 1n,
  requestId: keccak256(toHex('z')),
  expiry: 1n,
};
const { eip712Types } = await import('@proofpay/core');
const onchain = await r('quoteDigest', [q]);
checks.push([
  'EIP-712 digest (chain 44005 + address) matches client',
  onchain ===
    hashTypedData({
      domain: proofPayDomain(44005, a),
      types: eip712Types,
      primaryType: 'EvidenceQuote',
      message: q,
    }),
  'ok',
]);
for (const [n, ok, v] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  (${v})`);
process.exit(checks.every((x) => x[1]) ? 0 : 1);
