import type { Address, Hex } from 'viem';
import type { EvidenceQuote, InvoiceView, TemperatureReport } from '@proofpay/core';
import type {
  ActivityEvent,
  Operation,
  OperationKind,
  StoredQuote,
  StoredReport,
  ToolCall,
  ToolName,
} from './types.ts';

/** Off-chain evidence source. Implementations must be idempotent per requestId. */
export interface EvidenceProvider {
  getQuote(invoiceId: bigint, agent: Address): Promise<{ quote: EvidenceQuote; signature: Hex }>;
  /** Retrieves a purchased report. Never triggers payment. */
  fetchReport(
    invoiceId: bigint,
    requestId: Hex,
    sign: (message: string) => Promise<Hex>,
  ): Promise<{ ok: true; report: StoredReport } | { ok: false; reason: string; retryable: boolean }>;
}

export type TxOutcome =
  | { status: 'confirmed'; txHash: Hex; blockNumber: bigint }
  | { status: 'rejected'; code: string; message: string } // business rule rejection (simulation or revert)
  | { status: 'pending'; txHash: Hex | null; message: string }; // submitted/unknown: do not resubmit

/** Journaled transaction submission. Every method is idempotent on opKey. */
export interface PaymentGateway {
  purchaseEvidence(op: OpContext, quote: EvidenceQuote, signature: Hex): Promise<TxOutcome>;
  submitEvidence(op: OpContext, report: TemperatureReport, signature: Hex): Promise<TxOutcome>;
  requestReview(op: OpContext, reason: number): Promise<TxOutcome>;
  reconcile(opKey: string): Promise<Operation | null>;
}
export interface OpContext {
  opKey: string;
  kind: OperationKind;
  invoiceId: bigint;
  requestId: Hex | null;
  threadId: string | null;
}

export interface ChainReader {
  invoice(id: bigint): Promise<InvoiceView>;
  purchase(
    requestId: Hex,
  ): Promise<{ invoiceId: bigint; price: bigint; grantVersion: number; reportSubmitted: boolean }>;
  blockTimestamp(): Promise<bigint>;
}

export interface OperationRepository {
  get(opKey: string): Operation | null;
  insertPlanned(
    op: Omit<
      Operation,
      | 'status'
      | 'createdAt'
      | 'updatedAt'
      | 'txHash'
      | 'nonce'
      | 'rawTx'
      | 'blockNumber'
      | 'blockHash'
      | 'errorCode'
      | 'errorMessage'
    >,
  ): Operation;
  update(opKey: string, patch: Partial<Operation>): Operation;
  listByInvoice(invoiceId: bigint): Operation[];
  listOpen(): Operation[]; // submitted | unknown | planned
  /** Confirmed operations above a block height: provisional until that block is final. */
  listConfirmedAfter(afterBlock: bigint): Operation[];
  maxPendingNonce(from: Address): number | null;
}

export interface EvidenceRepository {
  saveQuote(q: StoredQuote): void;
  latestQuote(invoiceId: bigint): StoredQuote | null;
  getQuote(requestId: Hex): StoredQuote | null;
  saveReport(r: StoredReport): void;
  getReport(requestId: Hex): StoredReport | null;
  reportsForInvoice(invoiceId: bigint): StoredReport[];
}

export interface ActivityLog {
  append(e: Omit<ActivityEvent, 'createdAt' | 'id'>): ActivityEvent;
  list(invoiceId: bigint, afterId?: number): ActivityEvent[];
  subscribe(fn: (e: ActivityEvent) => void): () => void;
}

/** One decision step of the agent. Implementations: Claude (tool use) and labelled rule-based fallback. */
export interface AgentModel {
  readonly id: string; // e.g. "openai-compatible:qwen2.5:3b@127.0.0.1:11434", "claude:claude-opus-5-5", "rule-based-fallback"
  /** 'llm' = a real language model chooses tools; 'rule' = labelled deterministic fallback (no AI). */
  readonly kind: 'llm' | 'rule';
  /** Short human label for activity logs and the UI. */
  readonly label: string;
  decide(ctx: AgentContext): Promise<AgentDecision>;
}
export interface AgentContext {
  invoiceSummary: Record<string, unknown>;
  allowedTools: ToolName[];
  history: AgentTurn[];
  /** State text shown with the first message; kept verbatim so replays are append-only. */
  initialStateText: string;
}
export interface AgentTurn {
  call: ToolCall;
  callId: string;
  result: { ok: boolean; summary: string; data?: Record<string, unknown> };
  /** Opaque model-specific content to replay unchanged (e.g. Anthropic assistant blocks). */
  modelContent?: unknown;
  /** State text observed right after this tool ran; replayed verbatim. */
  stateTextAfter: string;
}
export interface AgentDecision {
  call: ToolCall | null; // null = model chose to stop
  callId: string;
  modelContent?: unknown;
  usage?: { inputTokens: number; outputTokens: number };
  note?: string; // short visible rationale (never hidden chain-of-thought)
}

/** Durable workflow checkpoint storage (LangGraph BaseCheckpointSaver behind this seam). */
export interface WorkflowCheckpointStore {
  /** Returns an object usable as a LangGraph checkpointer. Kept opaque to the domain. */
  saver(): unknown;
  close(): void;
}

export interface Clock {
  nowMs(): number;
}
