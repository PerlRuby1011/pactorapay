import type { Address, Hex, PublicClient } from 'viem';
import { proofPayEscrowAbi } from './abi.ts';
import { stateName, type InvoiceStateName } from './constants.ts';

/** Normalized read model of an on-chain invoice. */
export interface InvoiceView {
  id: bigint;
  buyer: Address;
  state: number;
  stateName: InvoiceStateName;
  terms: {
    supplier: Address;
    reviewer: Address;
    provider: Address;
    providerSigner: Address;
    principal: bigint;
    shipmentId: Hex;
    evidenceType: Hex;
    minTempTenthsC: number;
    maxTempTenthsC: number;
    coverageStart: bigint;
    coverageEnd: bigint;
    settlementDeadline: bigint;
    maxReportAge: number;
    reviewWindow: number;
    reviewPolicy: number;
    reviewTimeoutOutcome: number;
  };
  reviewReasons: number;
  reviewRequestedAt: bigint;
  budgetDeposited: bigint;
  budgetSpent: bigint;
  budgetWithdrawn: bigint;
  unusedBudget: bigint;
  grant: {
    agent: Address;
    actions: number;
    version: number;
    expiry: bigint;
    perPurchaseCap: bigint;
    totalCap: bigint;
    spent: bigint;
  };
}

type InvoiceTuple = Awaited<ReturnType<typeof readRaw>>;
async function readRaw(client: PublicClient, escrow: Address, id: bigint, blockNumber?: bigint) {
  return client.readContract({
    address: escrow,
    abi: proofPayEscrowAbi,
    functionName: 'getInvoice',
    args: [id],
    blockNumber,
  });
}

export function toInvoiceView(id: bigint, raw: InvoiceTuple): InvoiceView {
  const unused = raw.budgetDeposited - raw.budgetSpent - raw.budgetWithdrawn;
  return {
    id,
    buyer: raw.buyer,
    state: raw.state,
    stateName: stateName(raw.state),
    terms: { ...raw.terms },
    reviewReasons: raw.reviewReasons,
    reviewRequestedAt: raw.reviewRequestedAt,
    budgetDeposited: raw.budgetDeposited,
    budgetSpent: raw.budgetSpent,
    budgetWithdrawn: raw.budgetWithdrawn,
    unusedBudget: unused,
    grant: { ...raw.grant },
  };
}

/** Thin typed client. Reads only; writes go through an application PaymentGateway with journaling. */
export function proofPayReader(client: PublicClient, escrow: Address) {
  return {
    async invoice(id: bigint, blockNumber?: bigint): Promise<InvoiceView> {
      return toInvoiceView(id, await readRaw(client, escrow, id, blockNumber));
    },
    async purchase(requestId: Hex, blockNumber?: bigint) {
      return client.readContract({
        address: escrow,
        abi: proofPayEscrowAbi,
        functionName: 'getPurchase',
        args: [requestId],
        blockNumber,
      });
    },
    async invoiceCount(): Promise<bigint> {
      return client.readContract({ address: escrow, abi: proofPayEscrowAbi, functionName: 'invoiceCount' });
    },
    async isSolvent(): Promise<boolean> {
      return client.readContract({ address: escrow, abi: proofPayEscrowAbi, functionName: 'isSolvent' });
    },
    async reviewDeadline(id: bigint): Promise<bigint> {
      return client.readContract({
        address: escrow,
        abi: proofPayEscrowAbi,
        functionName: 'reviewDeadline',
        args: [id],
      });
    },
  };
}
export type ProofPayReader = ReturnType<typeof proofPayReader>;
