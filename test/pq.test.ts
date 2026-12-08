import { describe, expect, it } from 'vitest';
import { keccak256, toHex, type Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import {
  pqKeygen,
  pqReportMessage,
  pqSignReport,
  pqVerifyReport,
  SignedReportWire,
  type TemperatureReport,
} from '@proofpay/core';

const escrow = '0x9167f6FF969c79512BA683D46c7944F5C74F32F4' as const;
const body: Omit<TemperatureReport, 'nonce'> = {
  invoiceId: 7n,
  shipmentId: keccak256(toHex('DEMO-REEFER-GOOD')),
  evidenceType: keccak256(toHex('TEMPERATURE_LOG_V1')),
  provider: '0x034798CD50Ac718b2A98476dA385Aab6Fb1be3c0',
  requestId: keccak256(toHex('req')),
  observedMinTenthsC: 33,
  observedMaxTenthsC: 57,
  coverageStart: 1000n,
  coverageEnd: 2000n,
  issuedAt: 2100n,
  rawDataHash: keccak256(toHex('raw')),
};

describe('post-quantum report attestation (ML-DSA-65)', () => {
  const seed = generatePrivateKey();
  const pin = pqKeygen(seed).publicKeyId;
  const { attestation, nonce } = pqSignReport(seed, 44005, escrow, body);
  const report: TemperatureReport = { ...body, nonce };
  const opts = { chainId: 44005, escrow, pinnedPublicKeyId: pin };

  it('signs and verifies; the report nonce commits to the signature', () => {
    expect(attestation.scheme).toBe('ML-DSA-65');
    expect(nonce).toBe(keccak256(attestation.signature));
    expect(pqVerifyReport(report, attestation, opts)).toEqual({ ok: true });
  });

  it('rejects any changed report field', () => {
    const v = pqVerifyReport({ ...report, observedMaxTenthsC: 95 }, attestation, opts);
    expect(v.ok).toBe(false);
  });

  it('rejects a signature from an unpinned key, even if self-consistent', () => {
    const other = pqSignReport(generatePrivateKey(), 44005, escrow, body);
    const v = pqVerifyReport({ ...body, nonce: other.nonce }, other.attestation, opts);
    expect(v).toEqual({ ok: false, reason: 'post-quantum public key is not the pinned provider key' });
  });

  it('rejects when the nonce does not commit to the signature', () => {
    const v = pqVerifyReport({ ...report, nonce: keccak256(toHex('other')) }, attestation, opts);
    expect(v).toEqual({ ok: false, reason: 'report nonce does not commit to this post-quantum signature' });
  });

  it('is domain-separated by chain and contract', () => {
    expect(pqVerifyReport(report, attestation, { ...opts, chainId: 31337 }).ok).toBe(false);
    expect(
      pqVerifyReport(report, attestation, { ...opts, escrow: '0x0000000000000000000000000000000000000001' })
        .ok,
    ).toBe(false);
    expect(toHex(pqReportMessage(44005, escrow, body))).not.toBe(toHex(pqReportMessage(31337, escrow, body)));
  });

  it('rejects a corrupted signature byte', () => {
    const sig = attestation.signature;
    const flipped = (sig.slice(0, 100) + (sig[100] === 'a' ? 'b' : 'a') + sig.slice(101)) as Hex;
    const v = pqVerifyReport(
      { ...report, nonce: keccak256(flipped) },
      { ...attestation, signature: flipped },
      opts,
    );
    expect(v).toEqual({ ok: false, reason: 'ML-DSA-65 signature invalid' });
  });

  it('wire schema accepts a real attestation and rejects malformed sizes', () => {
    const base = {
      schema: 'proofpay.v1.report',
      report: {
        invoiceId: '7',
        shipmentId: body.shipmentId,
        evidenceType: body.evidenceType,
        provider: body.provider,
        requestId: body.requestId,
        observedMinTenthsC: 33,
        observedMaxTenthsC: 57,
        coverageStart: '1000',
        coverageEnd: '2000',
        issuedAt: '2100',
        rawDataHash: body.rawDataHash,
        nonce,
      },
      signature: `0x${'11'.repeat(65)}`,
      rawLog: { readings: [] },
      notes: '',
      demo: true,
    };
    expect(SignedReportWire.safeParse({ ...base, pqAttestation: attestation }).success).toBe(true);
    expect(
      SignedReportWire.safeParse({ ...base, pqAttestation: { ...attestation, signature: '0x1234' } }).success,
    ).toBe(false);
  });
});
