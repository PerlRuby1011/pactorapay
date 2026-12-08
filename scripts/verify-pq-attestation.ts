/**
 * Independent post-quantum check of submitted evidence.
 *   npx tsx --env-file=.env.aevum scripts/verify-pq-attestation.ts <invoiceId>     (or local: npx tsx … <invoiceId>)
 *
 * For each EvidenceSubmitted event of the invoice: reads the submitEvidence transaction calldata from the chain,
 * decodes the ECDSA-signed report actually submitted (including its nonce), loads the stored ML-DSA-65 attestation,
 * and checks that (1) the on-chain nonce == keccak256(ML-DSA signature) and (2) the signature verifies under the
 * pinned provider key. Read-only.
 */
import { createPublicClient, decodeFunctionData, http } from 'viem';
import {
  proofPayEscrowAbi,
  pqVerifyReport,
  type PqAttestation,
  type TemperatureReport,
} from '@proofpay/core';
import { DATA_DIR, loadConfig } from '../src/config.ts';
import { chainFor } from '../src/adapters/chain/chains.ts';
import { openDb } from '../src/adapters/db/sqlite.ts';
import { SqliteEvidenceRepository } from '../src/adapters/db/repositories.ts';
import { getEventsChunked } from '../src/adapters/chain/logs.ts';
import { join } from 'node:path';

const id = BigInt(process.argv[2] ?? '1');
const cfg = loadConfig();
if (!cfg.pq.pinnedPublicKeyId) throw new Error('no pinned PROVIDER_PQ_PUBLIC_KEY_ID configured');
const client = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) });
const db = openDb(join(DATA_DIR, 'app.db'));
const evidence = new SqliteEvidenceRepository(db);

const logs = await getEventsChunked(
  client,
  { address: cfg.escrow, abi: proofPayEscrowAbi, eventName: 'EvidenceSubmitted', args: { invoiceId: id } },
  cfg.deployBlock,
);
if (logs.length === 0) console.log(`invoice ${id}: no submitted evidence`);
let allOk = logs.length > 0;
for (const l of logs) {
  const tx = await client.getTransaction({ hash: l.transactionHash! });
  const call = decodeFunctionData({ abi: proofPayEscrowAbi, data: tx.input });
  if (call.functionName !== 'submitEvidence') continue;
  const onchain = call.args[1] as TemperatureReport;
  const stored = evidence.getReport(onchain.requestId);
  const att = stored?.payload.pqAttestation as PqAttestation | undefined;
  if (!att) {
    console.log(`FAIL  request ${onchain.requestId.slice(0, 10)}…: no post-quantum attestation stored`);
    allOk = false;
    continue;
  }
  const v = pqVerifyReport(onchain, att, {
    chainId: cfg.chainId,
    escrow: cfg.escrow,
    pinnedPublicKeyId: cfg.pq.pinnedPublicKeyId,
  });
  allOk &&= v.ok;
  console.log(
    `${v.ok ? 'PASS' : 'FAIL'}  request ${onchain.requestId.slice(0, 10)}…  tx ${l.transactionHash}\n` +
      `      on-chain nonce ${onchain.nonce}\n      ${att.scheme} key id ${att.publicKeyId} (pinned ${cfg.pq.pinnedPublicKeyId})` +
      (v.ok ? '' : `\n      reason: ${v.reason}`),
  );
}
db.close();
process.exit(allOk ? 0 : 1);
