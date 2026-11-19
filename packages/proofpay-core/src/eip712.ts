import type { Address, Hex } from 'viem';

/** Canonical EIP-712 type strings, identical to ProofPayTypes.sol (asserted in tests). */
export const QUOTE_TYPE_STRING =
  'EvidenceQuote(uint256 invoiceId,bytes32 shipmentId,bytes32 evidenceType,address provider,address signer,address agent,uint32 grantVersion,uint256 price,bytes32 requestId,uint64 expiry)';
export const REPORT_TYPE_STRING =
  'TemperatureReport(uint256 invoiceId,bytes32 shipmentId,bytes32 evidenceType,address provider,bytes32 requestId,int32 observedMinTenthsC,int32 observedMaxTenthsC,uint64 coverageStart,uint64 coverageEnd,uint64 issuedAt,bytes32 rawDataHash,bytes32 nonce)';

export const eip712Types = {
  EvidenceQuote: [
    { name: 'invoiceId', type: 'uint256' },
    { name: 'shipmentId', type: 'bytes32' },
    { name: 'evidenceType', type: 'bytes32' },
    { name: 'provider', type: 'address' },
    { name: 'signer', type: 'address' },
    { name: 'agent', type: 'address' },
    { name: 'grantVersion', type: 'uint32' },
    { name: 'price', type: 'uint256' },
    { name: 'requestId', type: 'bytes32' },
    { name: 'expiry', type: 'uint64' },
  ],
  TemperatureReport: [
    { name: 'invoiceId', type: 'uint256' },
    { name: 'shipmentId', type: 'bytes32' },
    { name: 'evidenceType', type: 'bytes32' },
    { name: 'provider', type: 'address' },
    { name: 'requestId', type: 'bytes32' },
    { name: 'observedMinTenthsC', type: 'int32' },
    { name: 'observedMaxTenthsC', type: 'int32' },
    { name: 'coverageStart', type: 'uint64' },
    { name: 'coverageEnd', type: 'uint64' },
    { name: 'issuedAt', type: 'uint64' },
    { name: 'rawDataHash', type: 'bytes32' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export function proofPayDomain(chainId: number, verifyingContract: Address) {
  return { name: 'ProofPayEscrow', version: '1', chainId, verifyingContract } as const;
}

export interface EvidenceQuote {
  invoiceId: bigint;
  shipmentId: Hex;
  evidenceType: Hex;
  provider: Address;
  signer: Address;
  agent: Address;
  grantVersion: number;
  price: bigint;
  requestId: Hex;
  expiry: bigint;
}

export interface TemperatureReport {
  invoiceId: bigint;
  shipmentId: Hex;
  evidenceType: Hex;
  provider: Address;
  requestId: Hex;
  observedMinTenthsC: number;
  observedMaxTenthsC: number;
  coverageStart: bigint;
  coverageEnd: bigint;
  issuedAt: bigint;
  rawDataHash: Hex;
  nonce: Hex;
}

/** Message format for off-chain challenge signatures (report access, API sessions). */
export function challengeMessage(c: {
  purpose: 'report-access' | 'api-session';
  audience: string;
  chainId: number;
  contract: Address;
  invoiceId?: bigint;
  requestId?: Hex;
  nonce: string;
  expiresAt: number;
}): string {
  return [
    'ProofPay signed challenge (no transaction, no cost)',
    `purpose: ${c.purpose}`,
    `audience: ${c.audience}`,
    `chainId: ${c.chainId}`,
    `contract: ${c.contract}`,
    `invoiceId: ${c.invoiceId?.toString() ?? '-'}`,
    `requestId: ${c.requestId ?? '-'}`,
    `nonce: ${c.nonce}`,
    `expiresAt: ${c.expiresAt}`,
  ].join('\n');
}
