import { z } from 'zod';

/** Wire schemas (JSON): bigints travel as decimal strings, bytes as 0x-hex. Version pinned to proofpay.v1. */
const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const uintStr = z.string().regex(/^\d{1,78}$/);
const sig = z.string().regex(/^0x[0-9a-fA-F]{130}$/);

export const QuoteWire = z
  .object({
    invoiceId: uintStr,
    shipmentId: hex32,
    evidenceType: hex32,
    provider: address,
    signer: address,
    agent: address,
    grantVersion: z
      .number()
      .int()
      .min(1)
      .max(2 ** 32 - 1),
    price: uintStr,
    requestId: hex32,
    expiry: uintStr,
  })
  .strict();

export const SignedQuoteWire = z
  .object({ schema: z.literal('proofpay.v1.quote'), quote: QuoteWire, signature: sig, demo: z.literal(true) })
  .strict();

export const ReportWire = z
  .object({
    invoiceId: uintStr,
    shipmentId: hex32,
    evidenceType: hex32,
    provider: address,
    requestId: hex32,
    observedMinTenthsC: z
      .number()
      .int()
      .min(-(2 ** 31))
      .max(2 ** 31 - 1),
    observedMaxTenthsC: z
      .number()
      .int()
      .min(-(2 ** 31))
      .max(2 ** 31 - 1),
    coverageStart: uintStr,
    coverageEnd: uintStr,
    issuedAt: uintStr,
    rawDataHash: hex32,
    nonce: hex32,
  })
  .strict();

export const ReadingWire = z.object({ t: z.number().int(), tenthsC: z.number().int() }).strict();

/** Report delivered by the provider. `notes` is untrusted free text and must never drive authority. */
export const SignedReportWire = z
  .object({
    schema: z.literal('proofpay.v1.report'),
    report: ReportWire,
    signature: sig,
    rawLog: z.object({ readings: z.array(ReadingWire).max(10_000) }).strict(),
    notes: z.string().max(4_000),
    /** Optional post-quantum attestation (ML-DSA-65); see pq.ts. Required when the client pins a PQ key. */
    pqAttestation: z
      .object({
        scheme: z.literal('ML-DSA-65'),
        publicKey: z.string().regex(/^0x[0-9a-fA-F]{3904}$/),
        publicKeyId: hex32,
        signature: z.string().regex(/^0x[0-9a-fA-F]{6618}$/),
      })
      .strict()
      .optional(),
    demo: z.literal(true),
  })
  .strict();

export type SignedQuoteWireT = z.infer<typeof SignedQuoteWire>;
export type SignedReportWireT = z.infer<typeof SignedReportWire>;
