import { keccak256, toHex, getAddress, type Address, type Hex } from 'viem';
import type { EvidenceQuote, TemperatureReport } from './eip712.ts';
import { QuoteWire, ReportWire, type SignedReportWireT } from './schemas.ts';
import type { z } from 'zod';

export function quoteToWire(q: EvidenceQuote): z.infer<typeof QuoteWire> {
  return {
    invoiceId: q.invoiceId.toString(),
    shipmentId: q.shipmentId,
    evidenceType: q.evidenceType,
    provider: q.provider,
    signer: q.signer,
    agent: q.agent,
    grantVersion: q.grantVersion,
    price: q.price.toString(),
    requestId: q.requestId,
    expiry: q.expiry.toString(),
  };
}

export function quoteFromWire(w: z.infer<typeof QuoteWire>): EvidenceQuote {
  return {
    invoiceId: BigInt(w.invoiceId),
    shipmentId: w.shipmentId as Hex,
    evidenceType: w.evidenceType as Hex,
    provider: getAddress(w.provider),
    signer: getAddress(w.signer),
    agent: getAddress(w.agent),
    grantVersion: w.grantVersion,
    price: BigInt(w.price),
    requestId: w.requestId as Hex,
    expiry: BigInt(w.expiry),
  };
}

export function reportToWire(r: TemperatureReport): z.infer<typeof ReportWire> {
  return {
    invoiceId: r.invoiceId.toString(),
    shipmentId: r.shipmentId,
    evidenceType: r.evidenceType,
    provider: r.provider,
    requestId: r.requestId,
    observedMinTenthsC: r.observedMinTenthsC,
    observedMaxTenthsC: r.observedMaxTenthsC,
    coverageStart: r.coverageStart.toString(),
    coverageEnd: r.coverageEnd.toString(),
    issuedAt: r.issuedAt.toString(),
    rawDataHash: r.rawDataHash,
    nonce: r.nonce,
  };
}

export function reportFromWire(w: z.infer<typeof ReportWire>): TemperatureReport {
  return {
    invoiceId: BigInt(w.invoiceId),
    shipmentId: w.shipmentId as Hex,
    evidenceType: w.evidenceType as Hex,
    provider: getAddress(w.provider),
    requestId: w.requestId as Hex,
    observedMinTenthsC: w.observedMinTenthsC,
    observedMaxTenthsC: w.observedMaxTenthsC,
    coverageStart: BigInt(w.coverageStart),
    coverageEnd: BigInt(w.coverageEnd),
    issuedAt: BigInt(w.issuedAt),
    rawDataHash: w.rawDataHash as Hex,
    nonce: w.nonce as Hex,
  };
}

/** Canonical hash of the raw reading log (ordered array, fixed key order). */
export function hashRawLog(readings: SignedReportWireT['rawLog']['readings']): Hex {
  const canonical = JSON.stringify(readings.map((r) => [r.t, r.tenthsC]));
  return keccak256(toHex(canonical));
}

/** Human labels → bytes32 ids used on-chain. */
export const labelId = (label: string): Hex => keccak256(toHex(label));

export const formatUsd8 = (units: bigint): string => {
  const neg = units < 0n;
  const u = neg ? -units : units;
  const whole = u / 1_000_000n;
  const frac = (u % 1_000_000n)
    .toString()
    .padStart(6, '0')
    .replace(/0{1,4}$/, '');
  return `${neg ? '-' : ''}${whole}.${frac.length < 2 ? frac.padEnd(2, '0') : frac}`;
};

export const formatTenthsC = (t: number) => `${(t / 10).toFixed(1)} °C`;

export type { Address };
