import { z } from 'zod';
import { getAddress, type Address, type Hex, type PrivateKeyAccount, type PublicClient } from 'viem';
import {
  InvoiceState,
  Reason,
  describeReasons,
  formatTenthsC,
  formatUsd8,
  proofPayEscrowAbi,
  type InvoiceView,
  type ProofPayReader,
} from '@proofpay/core';
import type {
  ActivityLog,
  EvidenceProvider,
  EvidenceRepository,
  OperationRepository,
} from '../domain/interfaces.ts';
import type { EvidenceSituation, ToolCall, ToolName, ToolResult } from '../domain/types.ts';
import { TOOL_NAMES } from '../domain/types.ts';
import { previewClassification, situation, type ChainPurchase } from '../domain/rules.ts';
import type { JournaledGateway } from '../adapters/chain/gateway.ts';
import { EventLogCache } from '../adapters/chain/logs.ts';

/** Strict per-tool input schemas. The model can only reference IDs the system already holds. */
const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
export const ToolInputSchemas: Record<ToolName, z.ZodType> = {
  get_invoice: z.object({}).strict(),
  list_missing_evidence: z.object({}).strict(),
  get_quote: z.object({}).strict(),
  purchase_evidence: z.object({ requestId: hex32 }).strict(),
  fetch_report: z.object({ requestId: hex32 }).strict(),
  submit_evidence: z.object({ requestId: hex32 }).strict(),
  request_review: z.object({ reason: z.enum(['provider_non_delivery', 'agent_escalation']) }).strict(),
  explain: z.object({ summary: z.string().min(1).max(400) }).strict(),
};

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  get_invoice: 'Read the current on-chain invoice: state, fixed terms, evidence budget and your grant.',
  list_missing_evidence: 'List evidence still required before the invoice can settle.',
  get_quote: 'Ask the invoice’s fixed evidence provider for a signed price quote. Costs nothing.',
  purchase_evidence:
    'Pay for the quoted report from the evidence budget. Only the requestId of the current valid quote is accepted; payee and price come from the provider-signed quote.',
  fetch_report: 'Retrieve a report you already paid for. Never pays again.',
  submit_evidence:
    'Submit the retrieved signed report to the escrow contract. The contract decides: release to supplier, or human review.',
  request_review:
    'Escalate to the human reviewer when you cannot proceed safely (e.g. paid report not delivered).',
  explain: 'Record a short plain-language status note for the buyer. No side effects.',
};

/** C0 controls (except tab/newline), DEL, zero-width and bidi-override characters. */
const UNTRUSTED_STRIP = new RegExp(
  // eslint-disable-next-line no-control-regex -- intentionally matches control characters to strip them
  '[\\u0000-\\u0008\\u000b-\\u001f\\u007f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]',
  'g',
);

/** Removes control characters and truncates untrusted text before it is shown to a model. */
export function sanitizeUntrusted(s: string, max = 800): string {
  return s.replace(UNTRUSTED_STRIP, ' ').slice(0, max);
}

export interface ToolboxDeps {
  client: PublicClient;
  escrow: Address;
  deployBlock: bigint;
  reader: ProofPayReader;
  provider: EvidenceProvider;
  gateway: JournaledGateway;
  ops: OperationRepository;
  evidence: EvidenceRepository;
  activity: ActivityLog & { countKind(invoiceId: bigint, kind: string): number };
  agent: PrivateKeyAccount;
}

export class AgentToolbox {
  private logCache: EventLogCache;
  constructor(private d: ToolboxDeps) {
    this.logCache = new EventLogCache(d.client);
  }

  get agentAddress(): Address {
    return this.d.agent.address;
  }

  async chainPurchases(invoiceId: bigint): Promise<ChainPurchase[]> {
    const logs = (await this.logCache.get(
      `EvidencePurchased:${invoiceId}`,
      { address: this.d.escrow, abi: proofPayEscrowAbi, eventName: 'EvidencePurchased', args: { invoiceId } },
      this.d.deployBlock,
    )) as unknown as { args: { requestId?: Hex } }[];
    const out: ChainPurchase[] = [];
    for (const l of logs) {
      const p = await this.d.reader.purchase(l.args.requestId!);
      if (p.invoiceId === invoiceId)
        out.push({
          requestId: l.args.requestId!,
          grantVersion: p.grantVersion,
          reportSubmitted: p.reportSubmitted,
        });
    }
    return out;
  }

  /** Deterministic read of everything the agent may know. No side effects. */
  async observe(invoiceId: bigint): Promise<EvidenceSituation> {
    const [invoice, block, chainPurchases] = await Promise.all([
      this.d.reader.invoice(invoiceId),
      this.d.client.getBlock(),
      this.chainPurchases(invoiceId),
    ]);
    return situation({
      invoice,
      nowSec: block.timestamp,
      agent: this.d.agent.address,
      latestQuote: this.d.evidence.latestQuote(invoiceId),
      ops: this.d.ops.listByInvoice(invoiceId),
      chainPurchases,
      reports: this.d.evidence.reportsForInvoice(invoiceId),
      fetchFailures: this.d.activity.countKind(invoiceId, 'tool.fetch_report.failed'),
    });
  }

  summarize(s: EvidenceSituation): Record<string, unknown> {
    const inv = s.invoice;
    return {
      invoiceId: inv.id.toString(),
      state: inv.stateName,
      principal_tUSD8: formatUsd8(inv.terms.principal),
      allowedRange: `${formatTenthsC(inv.terms.minTempTenthsC)} to ${formatTenthsC(inv.terms.maxTempTenthsC)}`,
      coverageWindow: { start: Number(inv.terms.coverageStart), end: Number(inv.terms.coverageEnd) },
      settlementDeadline: Number(inv.terms.settlementDeadline),
      evidenceBudgetRemaining_tUSD8: formatUsd8(inv.unusedBudget),
      yourGrant: {
        version: inv.grant.version,
        active: getAddress(inv.grant.agent) === this.d.agent.address,
        perPurchaseCap_tUSD8: formatUsd8(inv.grant.perPurchaseCap),
        totalCapRemaining_tUSD8: formatUsd8(inv.grant.totalCap - inv.grant.spent),
        expiresAt: Number(inv.grant.expiry),
      },
      missingEvidence: s.missing,
      validQuote: s.validQuote
        ? {
            requestId: s.validQuote.requestId,
            price_tUSD8: formatUsd8(s.validQuote.quote.price),
            expiresAt: Number(s.validQuote.quote.expiry),
          }
        : null,
      paidReportAwaitingRetrieval:
        s.confirmedUnreportedPurchase && !s.fetchedReport ? s.confirmedUnreportedPurchase : null,
      retrievedReportReadyToSubmit: s.fetchedReport ? s.fetchedReport.requestId : null,
      purchaseInFlight: s.pendingPurchase
        ? { requestId: s.pendingPurchase.requestId, status: s.pendingPurchase.status }
        : null,
      reportFetchFailures: s.fetchFailures,
      reviewReasons: describeReasons(inv.reviewReasons),
    };
  }

  /** Executes one tool call with schema, state and authority checks. Never throws for business outcomes. */
  async execute(invoiceId: bigint, threadId: string, call: ToolCall): Promise<ToolResult> {
    if (!(TOOL_NAMES as readonly string[]).includes(call.name))
      return { ok: false, summary: `Unknown tool ${call.name}` };
    const parsed = ToolInputSchemas[call.name].safeParse(call.input ?? {});
    if (!parsed.success) return { ok: false, summary: `Invalid arguments for ${call.name}` };
    const input = parsed.data as Record<string, string>;
    const s = await this.observe(invoiceId); // re-read authority and financial state before any mutation
    if (!s.allowedTools.includes(call.name))
      return {
        ok: false,
        summary:
          `${call.name} is not allowed now (invoice ${s.invoice.stateName}).` +
          (call.name === 'fetch_report' && s.fetchedReport
            ? ' The paid report was already retrieved and is ready to submit.'
            : '') +
          ` Allowed now: ${s.allowedTools.join(', ')}.`,
        data: { allowedTools: s.allowedTools },
      };
    const log = (
      kind: string,
      level: 'info' | 'pending' | 'success' | 'warning' | 'error',
      message: string,
      data?: Record<string, unknown>,
    ) => this.d.activity.append({ invoiceId, threadId, kind, level, message, data });

    switch (call.name) {
      case 'get_invoice':
        return { ok: true, summary: `Invoice is ${s.invoice.stateName}`, data: this.summarize(s) };

      case 'list_missing_evidence':
        return {
          ok: true,
          summary: s.missing.length ? `Missing: ${s.missing.join('; ')}` : 'No evidence missing',
          data: { missing: s.missing },
        };

      case 'explain':
        log('agent.explain', 'info', sanitizeUntrusted(input.summary!, 400));
        return { ok: true, summary: 'Noted' };

      case 'get_quote': {
        let q;
        try {
          q = await this.d.provider.getQuote(invoiceId, this.d.agent.address);
        } catch (e) {
          log(
            'tool.get_quote.failed',
            'warning',
            `Quote request failed: ${(e as Error).message.slice(0, 160)}`,
          );
          return { ok: false, summary: 'Provider did not return a valid quote' };
        }
        const problem = this.checkQuote(s.invoice, q.quote);
        if (problem) {
          log('tool.get_quote.rejected', 'warning', `Quote rejected locally: ${problem}`);
          return { ok: false, summary: `Quote rejected: ${problem}` };
        }
        this.d.evidence.saveQuote({
          requestId: q.quote.requestId,
          invoiceId,
          quote: q.quote,
          signature: q.signature,
          createdAt: Date.now(),
        });
        log(
          'tool.get_quote',
          'info',
          `Signed quote received: ${formatUsd8(q.quote.price)} tUSD8 from the invoice’s fixed provider`,
          {
            requestId: q.quote.requestId,
            price: q.quote.price,
          },
        );
        return {
          ok: true,
          summary: `Quote ${formatUsd8(q.quote.price)} tUSD8`,
          data: {
            requestId: q.quote.requestId,
            price_tUSD8: formatUsd8(q.quote.price),
            expiresAt: Number(q.quote.expiry),
          },
        };
      }

      case 'purchase_evidence': {
        const vq = s.validQuote!;
        if (input.requestId !== vq.requestId)
          return { ok: false, summary: 'requestId does not match the current valid quote' };
        log(
          'tool.purchase_evidence',
          'pending',
          `Paying ${formatUsd8(vq.quote.price)} tUSD8 from the evidence budget…`,
          { requestId: vq.requestId },
        );
        const out = await this.d.gateway.purchaseEvidence(
          {
            opKey: `purchase:${vq.requestId}`,
            kind: 'purchase',
            invoiceId,
            requestId: vq.requestId,
            threadId,
          },
          vq.quote,
          vq.signature,
        );
        return this.txResult('purchase_evidence', out, log, { requestId: vq.requestId });
      }

      case 'fetch_report': {
        const rid = s.confirmedUnreportedPurchase!;
        if (input.requestId !== rid)
          return { ok: false, summary: 'requestId is not a paid, unsubmitted purchase' };
        const existing = this.d.evidence.getReport(rid);
        const got = existing
          ? { ok: true as const, report: existing }
          : await this.d.provider.fetchReport(invoiceId, rid, (m) =>
              this.d.agent.signMessage({ message: m }),
            );
        if (!got.ok) {
          log(
            'tool.fetch_report.failed',
            'warning',
            `Report retrieval failed (${got.reason}). No new payment will be made.`,
            { requestId: rid },
          );
          return {
            ok: false,
            summary: `Report not retrieved: ${got.reason}`,
            data: { retryable: got.retryable, failuresSoFar: s.fetchFailures + 1 },
          };
        }
        this.d.evidence.saveReport(got.report);
        const r = got.report.report;
        const nowSec = (await this.d.client.getBlock()).timestamp;
        const preview = previewClassification(s.invoice, r, nowSec);
        log(
          'tool.fetch_report',
          'success',
          `Signed report retrieved: ${formatTenthsC(r.observedMinTenthsC)}–${formatTenthsC(r.observedMaxTenthsC)}${got.report.payload.pqAttestation ? ' · post-quantum attestation (ML-DSA-65) verified' : ''}`,
          { requestId: rid },
        );
        return {
          ok: true,
          summary: 'Report retrieved and signature verified',
          data: {
            requestId: rid,
            observedRange: `${formatTenthsC(r.observedMinTenthsC)} to ${formatTenthsC(r.observedMaxTenthsC)}`,
            coverage: { start: Number(r.coverageStart), end: Number(r.coverageEnd) },
            deterministicPreview: preview === 0 ? 'meets invoice conditions' : describeReasons(preview),
            untrusted_provider_notes: sanitizeUntrusted(got.report.payload.notes),
            postQuantumAttestation: got.report.payload.pqAttestation
              ? 'ML-DSA-65 signature verified against the pinned provider key; report nonce commits to it'
              : 'none',
          },
        };
      }

      case 'submit_evidence': {
        const rep = s.fetchedReport!;
        if (input.requestId !== rep.requestId)
          return { ok: false, summary: 'requestId does not match the retrieved report' };
        log('tool.submit_evidence', 'pending', 'Submitting signed report to the escrow contract…', {
          requestId: rep.requestId,
        });
        const out = await this.d.gateway.submitEvidence(
          { opKey: `submit:${rep.requestId}`, kind: 'submit', invoiceId, requestId: rep.requestId, threadId },
          rep.report,
          rep.signature,
        );
        const res = this.txResult('submit_evidence', out, log, { requestId: rep.requestId });
        if (out.status === 'confirmed') {
          const after = await this.d.reader.invoice(invoiceId);
          if (after.state === InvoiceState.Released) {
            log(
              'chain.released',
              'success',
              `Evidence accepted on-chain. ${formatUsd8(after.terms.principal)} tUSD8 released to the supplier.`,
              { txHash: out.txHash },
            );
            return { ...res, summary: 'Evidence accepted; principal released to supplier', control: 'done' };
          }
          if (after.state === InvoiceState.ReviewRequired) {
            log(
              'chain.review_required',
              'warning',
              `Authentic but adverse evidence: ${describeReasons(after.reviewReasons).join('; ')}. Human review required.`,
              { txHash: out.txHash, reasons: after.reviewReasons },
            );
            return {
              ...res,
              summary: `Review required: ${describeReasons(after.reviewReasons).join('; ')}`,
              control: 'await_review',
            };
          }
        }
        return res;
      }

      case 'request_review': {
        const reason =
          input.reason === 'provider_non_delivery' ? Reason.PROVIDER_NON_DELIVERY : Reason.AGENT_ESCALATION;
        const n = this.d.ops.listByInvoice(invoiceId).filter((o) => o.kind === 'request_review').length;
        log('tool.request_review', 'pending', `Escalating to human reviewer (${input.reason})…`);
        const out = await this.d.gateway.requestReview(
          {
            opKey: `request_review:${invoiceId}:${n}`,
            kind: 'request_review',
            invoiceId,
            requestId: null,
            threadId,
          },
          reason,
        );
        const res = this.txResult('request_review', out, log, {});
        return out.status === 'confirmed' ? { ...res, control: 'await_review' } : res;
      }
    }
  }

  private checkQuote(
    inv: InvoiceView,
    q: {
      invoiceId: bigint;
      shipmentId: Hex;
      evidenceType: Hex;
      provider: Address;
      signer: Address;
      agent: Address;
      grantVersion: number;
      price: bigint;
    },
  ) {
    if (
      q.invoiceId !== inv.id ||
      q.shipmentId !== inv.terms.shipmentId ||
      q.evidenceType !== inv.terms.evidenceType
    )
      return 'wrong invoice binding';
    if (
      getAddress(q.provider) !== getAddress(inv.terms.provider) ||
      getAddress(q.signer) !== getAddress(inv.terms.providerSigner)
    )
      return 'payee/signer is not the invoice provider';
    if (getAddress(q.agent) !== this.d.agent.address || q.grantVersion !== inv.grant.version)
      return 'not bound to this agent grant';
    if (q.price > inv.grant.perPurchaseCap || inv.grant.spent + q.price > inv.grant.totalCap)
      return 'price exceeds agent caps';
    if (q.price > inv.unusedBudget) return 'price exceeds unused evidence budget';
    return null;
  }

  private txResult(
    tool: string,
    out: Awaited<ReturnType<JournaledGateway['purchaseEvidence']>>,
    log: (
      k: string,
      l: 'info' | 'pending' | 'success' | 'warning' | 'error',
      m: string,
      d?: Record<string, unknown>,
    ) => unknown,
    extra: Record<string, unknown>,
  ): ToolResult {
    if (out.status === 'confirmed') {
      log(`chain.${tool}.confirmed`, 'success', `Confirmed on-chain in block ${out.blockNumber}`, {
        ...extra,
        txHash: out.txHash,
      });
      return { ok: true, summary: 'Confirmed on-chain', data: { ...extra, txHash: out.txHash } };
    }
    if (out.status === 'rejected') {
      log(`chain.${tool}.rejected`, 'error', out.message, { ...extra, code: out.code });
      return { ok: false, summary: out.message, data: { code: out.code } };
    }
    log(`chain.${tool}.pending`, 'pending', `${out.message}`, { ...extra, txHash: out.txHash });
    return { ok: false, summary: out.message, control: 'pending_chain', data: { txHash: out.txHash } };
  }
}
