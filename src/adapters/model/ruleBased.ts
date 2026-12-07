import type { AgentContext, AgentDecision, AgentModel } from '../../domain/interfaces.ts';

/**
 * LABELLED RULE-BASED FALLBACK (no LLM). Uses the same guarded tools as the Claude agent. Success here is not
 * evidence of LLM performance; it exists so the demo runs without paid API keys.
 */
export class RuleBasedModel implements AgentModel {
  readonly id = 'rule-based-fallback';
  readonly kind = 'rule' as const;
  readonly label = 'Rule-based fallback (no AI)';
  private seq = 0;

  async decide(ctx: AgentContext): Promise<AgentDecision> {
    const s = ctx.invoiceSummary as {
      validQuote?: { requestId: string } | null;
      paidReportAwaitingRetrieval?: string | null;
      retrievedReportReadyToSubmit?: string | null;
      reportFetchFailures?: number;
    };
    const allowed = new Set(ctx.allowedTools);
    const last = ctx.history.at(-1);
    const id = () => `rule-${++this.seq}`;
    const recentFailures = (name: string) =>
      ctx.history.slice(-3).filter((t) => t.call.name === name && !t.result.ok).length;

    if (allowed.has('submit_evidence') && s.retrievedReportReadyToSubmit)
      return {
        call: { name: 'submit_evidence', input: { requestId: s.retrievedReportReadyToSubmit } },
        callId: id(),
        note: 'Report retrieved; submitting to contract.',
      };
    if (allowed.has('fetch_report') && s.paidReportAwaitingRetrieval)
      return {
        call: { name: 'fetch_report', input: { requestId: s.paidReportAwaitingRetrieval } },
        callId: id(),
        note: 'Report paid; retrieving it.',
      };
    if (allowed.has('request_review') && (s.reportFetchFailures ?? 0) >= 3)
      return {
        call: { name: 'request_review', input: { reason: 'provider_non_delivery' } },
        callId: id(),
        note: 'Paid report not delivered; escalating.',
      };
    if (allowed.has('purchase_evidence') && s.validQuote)
      return {
        call: { name: 'purchase_evidence', input: { requestId: s.validQuote.requestId } },
        callId: id(),
        note: 'Valid quote within caps; purchasing.',
      };
    if (allowed.has('get_quote') && recentFailures('get_quote') < 2)
      return {
        call: { name: 'get_quote', input: {} },
        callId: id(),
        note: 'Temperature report missing; requesting a quote.',
      };
    if (last?.call.name !== 'explain')
      return {
        call: {
          name: 'explain',
          input: { summary: 'No permitted action can make progress right now; stopping.' },
        },
        callId: id(),
      };
    return { call: null, callId: id(), note: 'Nothing further to do.' };
  }
}
