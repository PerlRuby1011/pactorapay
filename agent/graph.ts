import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { InvoiceState, isTerminal } from '@proofpay/core';
import type { AgentModel, AgentTurn, ActivityLog } from '../src/domain/interfaces.ts';
import type { ToolCall } from '../src/domain/types.ts';
import type { AgentToolbox } from '../src/application/agentTools.ts';

/**
 * LangGraph workflow: observe → decide → act → observe …, with an explicit human-review pause.
 * LangGraph is orchestration only. Payment truth lives in the contract; operation truth in the journal.
 * Every node re-derives the situation from chain + journal, so resuming from any checkpoint is safe.
 */
export const LIMITS = {
  maxSteps: 12,
  maxLlmCalls: 10,
  // CPU-only local models need more wall time; still bounded.
  maxWallMs: Number(process.env.AGENT_MAX_WALL_MS ?? 600_000),
};

const State = Annotation.Root({
  invoiceId: Annotation<string>(),
  threadId: Annotation<string>(),
  startedAt: Annotation<number>(),
  initialStateText: Annotation<string>(),
  history: Annotation<AgentTurn[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  pending: Annotation<{
    call: ToolCall | null;
    callId: string;
    modelContent?: unknown;
    note?: string;
  } | null>({
    reducer: (_a, b) => b,
    default: () => null,
  }),
  steps: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  llmCalls: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  inputTokens: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  outputTokens: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  status: Annotation<'running' | 'awaiting_review' | 'pending_chain' | 'done' | 'failed'>({
    reducer: (_a, b) => b,
    default: () => 'running',
  }),
  outcome: Annotation<string>({ reducer: (_a, b) => b, default: () => '' }),
});
export type WorkflowState = typeof State.State;

export interface GraphDeps {
  toolbox: AgentToolbox;
  model: AgentModel;
  activity: ActivityLog;
  /** False once this worker no longer holds the invoice lease: no further actions may be taken. */
  canAct?: (invoiceId: bigint) => boolean;
  checkpointer: BaseCheckpointSaver;
}

export function buildAgentGraph(d: GraphDeps) {
  const log = (
    s: WorkflowState,
    kind: string,
    level: 'info' | 'pending' | 'success' | 'warning' | 'error',
    message: string,
    data?: Record<string, unknown>,
  ) =>
    d.activity.append({ invoiceId: BigInt(s.invoiceId), threadId: s.threadId, kind, level, message, data });

  const stateText = async (invoiceId: bigint) => {
    const sit = await d.toolbox.observe(invoiceId);
    return {
      sit,
      text: `Current invoice state (from chain and journal):\n${JSON.stringify(d.toolbox.summarize(sit))}\nAllowed now: ${sit.allowedTools.join(', ')}`,
    };
  };

  const observe = async (s: WorkflowState) => {
    if (d.canAct && !d.canAct(BigInt(s.invoiceId))) {
      log(
        s,
        'workflow.lease_lost',
        'error',
        'This worker lost the invoice lock; stopping before any further action.',
      );
      return { status: 'failed' as const, outcome: 'invoice lease lost' };
    }
    const { sit, text } = await stateText(BigInt(s.invoiceId));
    const patch: Partial<WorkflowState> = {};
    if (!s.initialStateText) patch.initialStateText = text;
    if (isTerminal(sit.invoice.state))
      return { ...patch, status: 'done' as const, outcome: `Invoice ${sit.invoice.stateName}` };
    if (sit.invoice.state === InvoiceState.ReviewRequired) {
      log(
        s,
        'workflow.paused',
        'warning',
        'Paused for human review. The reviewer decides on-chain; the agent will re-read chain state on resume.',
      );
      return { ...patch, status: 'awaiting_review' as const };
    }
    if (sit.pendingPurchase)
      return {
        ...patch,
        status: 'pending_chain' as const,
        outcome: 'A purchase is in flight; waiting for chain outcome',
      };
    if (
      s.steps >= LIMITS.maxSteps ||
      s.llmCalls >= LIMITS.maxLlmCalls ||
      Date.now() - s.startedAt > LIMITS.maxWallMs
    ) {
      log(s, 'agent.limit', 'warning', 'Agent step/time budget reached; stopping safely.');
      return { ...patch, status: 'failed' as const, outcome: 'budget limit reached' };
    }
    return { ...patch, status: 'running' as const };
  };

  const decide = async (s: WorkflowState) => {
    const { sit } = await stateText(BigInt(s.invoiceId));
    const decision = await d.model.decide({
      invoiceSummary: d.toolbox.summarize(sit),
      allowedTools: sit.allowedTools,
      history: s.history,
      initialStateText: s.initialStateText,
    });
    const isLlm = d.model.kind === 'llm';
    if (decision.call)
      log(
        s,
        'agent.decision',
        'info',
        `${d.model.label} chose ${decision.call.name}${decision.note ? ` — ${decision.note}` : ''}`,
        { tool: decision.call.name, model: d.model.id, modelKind: d.model.kind, input: decision.call.input },
      );
    else
      log(s, 'agent.stop', 'info', `${d.model.label} stopped${decision.note ? ` — ${decision.note}` : ''}`);
    return {
      pending: {
        call: decision.call,
        callId: decision.callId,
        modelContent: decision.modelContent,
        note: decision.note,
      },
      llmCalls: s.llmCalls + (isLlm ? 1 : 0),
      inputTokens: s.inputTokens + (decision.usage?.inputTokens ?? 0),
      outputTokens: s.outputTokens + (decision.usage?.outputTokens ?? 0),
      ...(decision.call ? {} : { status: 'done' as const, outcome: decision.note ?? 'agent stopped' }),
    };
  };

  const act = async (s: WorkflowState) => {
    const p = s.pending!;
    // Re-check ownership right before the side effect (the model call in `decide` can take minutes).
    if (d.canAct && !d.canAct(BigInt(s.invoiceId))) return { pending: null };
    const result = await d.toolbox.execute(BigInt(s.invoiceId), s.threadId, p.call!);
    const { text } = await stateText(BigInt(s.invoiceId));
    const turn: AgentTurn = {
      call: p.call!,
      callId: p.callId,
      result: { ok: result.ok, summary: result.summary, data: result.data },
      modelContent: p.modelContent,
      stateTextAfter: text,
    };
    return { history: [turn], pending: null, steps: s.steps + 1 };
  };

  const awaitReview = async (s: WorkflowState) => {
    // Note: LangGraph re-executes this node on resume, so nothing with side effects may precede interrupt().
    const resume = interrupt({ reason: 'review_required', invoiceId: s.invoiceId }) as
      { by: string } | undefined;
    log(
      s,
      'workflow.resumed',
      'info',
      `Resumed after review (${resume?.by ?? 'unknown'}); re-reading chain state.`,
    );
    return { status: 'running' as const };
  };

  const g = new StateGraph(State)
    .addNode('observe', observe)
    .addNode('decide', decide)
    .addNode('act', act)
    .addNode('await_review', awaitReview)
    .addEdge(START, 'observe')
    .addConditionalEdges(
      'observe',
      (s) => (s.status === 'running' ? 'decide' : s.status === 'awaiting_review' ? 'await_review' : END),
      ['decide', 'await_review', END],
    )
    .addConditionalEdges('decide', (s) => (s.pending?.call ? 'act' : END), ['act', END])
    .addEdge('act', 'observe')
    .addEdge('await_review', 'observe');

  return g.compile({ checkpointer: d.checkpointer });
}

export { Command };
