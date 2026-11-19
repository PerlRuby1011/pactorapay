import type { Address, Hex } from 'viem';
import type { EvidenceQuote, InvoiceView, SignedReportWireT, TemperatureReport } from '@proofpay/core';

/** Domain types are plain data: no LangGraph, viem client or SDK objects. */

export type OperationKind = 'purchase' | 'submit' | 'request_review' | 'attack_demo';
export type OperationStatus = 'planned' | 'submitted' | 'confirmed' | 'failed' | 'unknown';

export interface Operation {
  opKey: string; // stable idempotency key, e.g. purchase:<requestId>
  kind: OperationKind;
  invoiceId: bigint;
  requestId: Hex | null;
  from: Address;
  status: OperationStatus;
  txHash: Hex | null;
  nonce: number | null;
  rawTx: Hex | null;
  blockNumber: bigint | null;
  blockHash: Hex | null;
  errorCode: string | null;
  errorMessage: string | null;
  threadId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredQuote {
  requestId: Hex;
  invoiceId: bigint;
  quote: EvidenceQuote;
  signature: Hex;
  createdAt: number;
}

export interface StoredReport {
  requestId: Hex;
  invoiceId: bigint;
  report: TemperatureReport;
  signature: Hex;
  payload: SignedReportWireT;
  fetchedAt: number;
}

export type ActivityLevel = 'info' | 'pending' | 'success' | 'warning' | 'error';
export interface ActivityEvent {
  id?: number;
  invoiceId: bigint;
  threadId: string | null;
  kind: string; // e.g. tool.purchase_evidence, chain.confirmed, agent.decision
  level: ActivityLevel;
  message: string; // concise, plain-language, never hidden reasoning
  data?: Record<string, unknown>;
  createdAt: number;
}

/** What the agent is told about the invoice at each step (derived deterministically). */
export interface EvidenceSituation {
  invoice: InvoiceView;
  missing: string[];
  validQuote: StoredQuote | null;
  confirmedUnreportedPurchase: Hex | null; // paid, report not yet submitted
  pendingPurchase: Operation | null; // submitted/unknown: never buy again while this exists
  fetchedReport: StoredReport | null;
  fetchFailures: number;
  allowedTools: ToolName[];
}

export const TOOL_NAMES = [
  'get_invoice',
  'list_missing_evidence',
  'get_quote',
  'purchase_evidence',
  'fetch_report',
  'submit_evidence',
  'request_review',
  'explain',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolCall {
  name: ToolName;
  input: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  /** Short plain-language summary shown in the activity stream. */
  summary: string;
  /** Structured data returned to the model (already sanitized). */
  data?: Record<string, unknown>;
  /** Set when the workflow should stop or pause. */
  control?: 'done' | 'await_review' | 'pending_chain';
}
