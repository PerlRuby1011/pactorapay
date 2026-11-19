import { InvoiceState, Reason, isTerminal, type InvoiceView, type TemperatureReport } from '@proofpay/core';
import type { Hex } from 'viem';
import type { EvidenceSituation, Operation, StoredQuote, StoredReport, ToolName } from './types.ts';

/**
 * Deterministic preview of EvidenceRules.classify. The contract is authoritative; this exists so the UI and
 * agent can explain what will happen, and tests assert both agree.
 */
export function previewClassification(inv: InvoiceView, r: TemperatureReport, nowSec: bigint): number {
  let reasons = 0;
  if (r.observedMinTenthsC < inv.terms.minTempTenthsC || r.observedMaxTenthsC > inv.terms.maxTempTenthsC)
    reasons |= Reason.EXCURSION;
  if (r.coverageStart > inv.terms.coverageStart || r.coverageEnd < inv.terms.coverageEnd)
    reasons |= Reason.COVERAGE_GAP;
  if (nowSec - r.issuedAt > BigInt(inv.terms.maxReportAge)) reasons |= Reason.STALE;
  return reasons;
}

/** A purchase as recorded on-chain (from EvidencePurchased logs + getPurchase). Chain-authoritative. */
export interface ChainPurchase {
  requestId: Hex;
  grantVersion: number;
  reportSubmitted: boolean;
}

export interface SituationInput {
  invoice: InvoiceView;
  nowSec: bigint;
  agent: Hex;
  latestQuote: StoredQuote | null;
  ops: Operation[];
  chainPurchases: ChainPurchase[];
  reports: StoredReport[];
  fetchFailures: number;
}

const QUOTE_SAFETY_MARGIN_SEC = 60n;
export const MAX_FETCH_FAILURES = 3;

/**
 * Computes the agent's situation and the *only* tools it may call next. Authority is enforced again inside each
 * tool and finally by the contract; this narrows the model's options up front.
 *
 * Duplicate-payment rule: a new quote/purchase is offered only when there is no journaled purchase in flight and
 * no paid-but-unsubmitted purchase visible on-chain. The chain view makes this hold even if the local database or
 * workflow checkpoint is lost.
 */
export function situation(i: SituationInput): EvidenceSituation {
  const inv = i.invoice;
  const g = inv.grant;
  const grantActive = g.agent.toLowerCase() === i.agent.toLowerCase() && i.nowSec <= g.expiry;
  const can = (bit: number) => grantActive && (g.actions & bit) !== 0;
  const beforeDeadline = i.nowSec <= inv.terms.settlementDeadline;

  const pendingPurchase =
    i.ops.find((o) => o.kind === 'purchase' && ['planned', 'submitted', 'unknown'].includes(o.status)) ??
    null;
  const unreported = i.chainPurchases.filter((p) => !p.reportSubmitted);
  // Agent may only submit reports bought under its current grant version (contract rule ReportInvalid(5)).
  const usable = unreported.find((p) => p.grantVersion === g.version) ?? null;
  const confirmedUnreportedPurchase = usable?.requestId ?? null;
  const fetchedReport = usable ? (i.reports.find((r) => r.requestId === usable.requestId) ?? null) : null;

  const q = i.latestQuote;
  const validQuote =
    q &&
    q.quote.grantVersion === g.version &&
    q.quote.expiry > i.nowSec + QUOTE_SAFETY_MARGIN_SEC &&
    q.quote.price <= g.perPurchaseCap &&
    g.spent + q.quote.price <= g.totalCap &&
    q.quote.price <= inv.unusedBudget &&
    !i.ops.some((o) => o.kind === 'purchase' && o.requestId === q.requestId) &&
    !i.chainPurchases.some((p) => p.requestId === q.requestId)
      ? q
      : null;

  const open = inv.state === InvoiceState.Funded || inv.state === InvoiceState.EvidenceRequested;
  const missing: string[] = [];
  if (open)
    missing.push('signed temperature report covering the agreed window (evidence type TEMPERATURE_LOG_V1)');

  const allowed: ToolName[] = ['get_invoice', 'list_missing_evidence', 'explain'];
  if (open && beforeDeadline && !pendingPurchase) {
    if (fetchedReport) {
      if (can(2)) allowed.push('submit_evidence');
    } else if (usable) {
      if (i.fetchFailures < MAX_FETCH_FAILURES) allowed.push('fetch_report');
    } else if (unreported.length === 0 && can(1)) {
      allowed.push(validQuote ? 'purchase_evidence' : 'get_quote');
    }
  }
  if (inv.state === InvoiceState.EvidenceRequested && can(4) && !pendingPurchase)
    allowed.push('request_review');

  return {
    invoice: inv,
    missing,
    validQuote,
    confirmedUnreportedPurchase,
    pendingPurchase,
    fetchedReport,
    fetchFailures: i.fetchFailures,
    allowedTools: isTerminal(inv.state) ? ['get_invoice', 'explain'] : allowed,
  };
}
