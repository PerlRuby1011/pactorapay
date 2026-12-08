import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  bytesToHex,
  encodeAbiParameters,
  hashStruct,
  hexToBytes,
  keccak256,
  type Address,
  type Hex,
} from 'viem';
import { eip712Types, type TemperatureReport } from './eip712.ts';

/**
 * Post-quantum report attestation (ProofPay PQ v1).
 *
 * The provider signs each report with ML-DSA-65 (NIST FIPS 204) in addition to its ECDSA EIP-712 signature.
 * Binding without any contract change: the report's `nonce` field is set to keccak256(ML-DSA signature), and the
 * ECDSA-signed report submitted on-chain therefore commits to the post-quantum signature. The contract stores each
 * nonce (`reportNonceUsed`). Verification of ML-DSA happens off-chain (agent, reviewer, anyone with the public key).
 *
 * What this does NOT provide: on-chain ML-DSA verification, post-quantum wallets/transactions, or protection of
 * ECDSA-held funds. It makes evidence integrity verifiable with a quantum-resistant signature.
 */
export const PQ_SCHEME = 'ML-DSA-65' as const;
export const PQ_CONTEXT = 'ProofPay-PQ-attestation-v1';
const CONTEXT_BYTES = new TextEncoder().encode(PQ_CONTEXT);
const ZERO32 = `0x${'00'.repeat(32)}` as Hex;

export interface PqAttestation {
  scheme: typeof PQ_SCHEME;
  publicKey: Hex; // 1952 bytes
  publicKeyId: Hex; // keccak256(publicKey): the value that is pinned in configuration
  signature: Hex; // 3309 bytes
}

/** Deterministic key pair from a 32-byte seed (keep the seed secret, like a private key). */
export function pqKeygen(seed: Hex) {
  const s = hexToBytes(seed);
  if (s.length !== 32) throw new Error('PQ seed must be 32 bytes');
  const { publicKey, secretKey } = ml_dsa65.keygen(s);
  return { publicKey: bytesToHex(publicKey), secretKey, publicKeyId: keccak256(publicKey) };
}

export const pqPublicKeyId = (publicKey: Hex): Hex => keccak256(publicKey);

/** The exact bytes signed: domain (context, chain, escrow) + EIP-712 struct hash of the report with nonce = 0. */
export function pqReportMessage(
  chainId: number,
  escrow: Address,
  report: Omit<TemperatureReport, 'nonce'>,
): Uint8Array {
  const structHash = hashStruct({
    data: { ...report, nonce: ZERO32 },
    primaryType: 'TemperatureReport',
    types: eip712Types,
  });
  return hexToBytes(
    keccak256(
      encodeAbiParameters(
        [{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }],
        [PQ_CONTEXT, BigInt(chainId), escrow, structHash],
      ),
    ),
  );
}

/** Signs a report (nonce ignored) and returns the attestation plus the nonce that binds it. */
export function pqSignReport(
  seed: Hex,
  chainId: number,
  escrow: Address,
  report: Omit<TemperatureReport, 'nonce'>,
): { attestation: PqAttestation; nonce: Hex } {
  const { publicKey, secretKey, publicKeyId } = pqKeygen(seed);
  const sig = ml_dsa65.sign(pqReportMessage(chainId, escrow, report), secretKey, { context: CONTEXT_BYTES });
  const signature = bytesToHex(sig);
  return {
    attestation: { scheme: PQ_SCHEME, publicKey, publicKeyId, signature },
    nonce: keccak256(signature),
  };
}

export type PqVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Verifies an attestation against a report and a pinned public-key id. Checks, in order: scheme, pinned key,
 * nonce binding (nonce == keccak256(signature)), and the ML-DSA-65 signature itself.
 */
export function pqVerifyReport(
  report: TemperatureReport,
  att: PqAttestation,
  opts: { chainId: number; escrow: Address; pinnedPublicKeyId: Hex },
): PqVerdict {
  if (att.scheme !== PQ_SCHEME) return { ok: false, reason: `unsupported scheme ${att.scheme}` };
  if (pqPublicKeyId(att.publicKey).toLowerCase() !== opts.pinnedPublicKeyId.toLowerCase())
    return { ok: false, reason: 'post-quantum public key is not the pinned provider key' };
  if (keccak256(att.signature).toLowerCase() !== report.nonce.toLowerCase())
    return { ok: false, reason: 'report nonce does not commit to this post-quantum signature' };
  const { nonce: _nonce, ...rest } = report;
  void _nonce;
  let ok: boolean;
  try {
    ok = ml_dsa65.verify(
      hexToBytes(att.signature),
      pqReportMessage(opts.chainId, opts.escrow, rest),
      hexToBytes(att.publicKey),
      {
        context: CONTEXT_BYTES,
      },
    );
  } catch {
    ok = false;
  }
  return ok ? { ok: true } : { ok: false, reason: 'ML-DSA-65 signature invalid' };
}
