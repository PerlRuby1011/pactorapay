/** Mirrors contracts/src/ProofPayTypes.sol (contract version 1). Tests assert equality with the chain. */
export const CONTRACT_VERSION = 1n;
export const SCHEMA_VERSION = 'proofpay.v1';

export const InvoiceState = {
  None: 0,
  Created: 1,
  Funded: 2,
  EvidenceRequested: 3,
  ReviewRequired: 4,
  Released: 5,
  Refunded: 6,
} as const;
export type InvoiceStateName = keyof typeof InvoiceState;
export const stateName = (n: number): InvoiceStateName =>
  (Object.keys(InvoiceState) as InvoiceStateName[]).find((k) => InvoiceState[k] === n) ?? 'None';
export const isTerminal = (n: number) => n === InvoiceState.Released || n === InvoiceState.Refunded;

export const Action = { PURCHASE: 1, SUBMIT: 2, REQUEST_REVIEW: 4, ALL: 7 } as const;
export const Policy = { REVIEWER_MAY_RELEASE: 1, REVIEWER_MAY_REFUND: 2 } as const;
export const TimeoutOutcome = { RefundBuyer: 0, ReleaseSupplier: 1 } as const;

export const Reason = {
  EXCURSION: 1,
  COVERAGE_GAP: 2,
  STALE: 4,
  PROVIDER_NON_DELIVERY: 16,
  AGENT_ESCALATION: 32,
  BUYER_ESCALATION: 64,
} as const;

export function describeReasons(mask: number): string[] {
  const out: string[] = [];
  if (mask & Reason.EXCURSION) out.push('Temperature excursion outside agreed range');
  if (mask & Reason.COVERAGE_GAP) out.push('Report does not cover the full agreed window');
  if (mask & Reason.STALE) out.push('Report older than the agreed maximum age');
  if (mask & Reason.PROVIDER_NON_DELIVERY) out.push('Paid report was not delivered');
  if (mask & Reason.AGENT_ESCALATION) out.push('Agent escalated: could not proceed safely');
  if (mask & Reason.BUYER_ESCALATION) out.push('Buyer escalated');
  return out;
}

export const FinalReason = {
  1: 'Evidence accepted',
  2: 'Reviewer released',
  3: 'Reviewer refunded',
  4: 'Review window lapsed',
  5: 'Settlement deadline passed',
  6: 'Cancelled before funding',
} as const;

/** Custom error codes → plain-language explanations (see ProofPayEscrow.sol). */
export const QuoteErrorCodes: Record<number, string> = {
  1: 'quote is for a different invoice, shipment or evidence type',
  2: 'quote names a payee or signer other than the invoice provider',
  3: 'quote is bound to a different agent or an older grant version',
  4: 'quote expired',
  5: 'request ID already used',
  6: 'price is zero or above the per-purchase cap',
  7: 'purchase would exceed the agent total cap',
  8: 'purchase would exceed the unused evidence budget',
};
export const ReportErrorCodes: Record<number, string> = {
  1: 'report is for a different invoice, shipment or evidence type',
  2: 'report names a different provider',
  3: 'report request ID was never purchased for this invoice',
  4: 'a report was already submitted for this request',
  5: 'report was bought under an older agent grant',
  6: 'report nonce already used',
  7: 'observed minimum is above observed maximum',
  8: 'coverage window is malformed or ends after issue time',
  9: 'report is dated in the future',
};
export const GrantErrorCodes: Record<number, string> = {
  1: 'agent address is zero or a privileged party',
  2: 'unknown action bits',
  3: 'grant expiry is in the past',
  4: 'per-purchase cap exceeds total cap',
  5: 'purchase permission requires a per-purchase cap',
  10: 'agent grant expired',
  11: 'agent grant does not permit this action',
};

export const DEMO_EVIDENCE_TYPE_LABEL = 'TEMPERATURE_LOG_V1';
