import Anthropic from '@anthropic-ai/sdk';
import type { AgentContext, AgentDecision, AgentModel } from '../../domain/interfaces.ts';
import { TOOL_NAMES, type ToolName } from '../../domain/types.ts';
import { AGENT_SYSTEM_PROMPT, AGENT_TASK_TEXT, toolSpecs } from '../../application/agentPrompt.ts';

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;
type Msg = Anthropic.Beta.Messages.BetaMessageParam;

/** Real tool-using Claude agent: one decision per call; the workflow (LangGraph) owns the loop. */
export class ClaudeModel implements AgentModel {
  readonly id: string;
  readonly kind = 'llm' as const;
  readonly label: string;
  private client: Anthropic;
  private tools: Anthropic.Beta.Messages.BetaTool[];

  constructor(
    private o: { model: string; effort: 'low' | 'medium' | 'high'; maxTokens?: number; apiKey?: string },
  ) {
    this.id = `claude:${o.model}`;
    this.label = `Claude ${o.model}`;
    this.client = new Anthropic(
      o.apiKey ? { apiKey: o.apiKey, maxRetries: 2, timeout: 60_000 } : { maxRetries: 2, timeout: 60_000 },
    );
    // Stable, deterministic tool list (all tools always declared → cache-friendly; authority enforced server-side).
    this.tools = toolSpecs().map(
      (t) =>
        ({
          name: t.name,
          description: t.description,
          strict: true,
          input_schema: t.parameters,
        }) as Anthropic.Beta.Messages.BetaTool,
    );
  }

  /** Append-only: every earlier message is rebuilt byte-for-byte from stored turns (preserves thinking + cache). */
  private buildMessages(ctx: AgentContext): Msg[] {
    const messages: Msg[] = [{ role: 'user', content: `${AGENT_TASK_TEXT}\n\n${ctx.initialStateText}` }];
    for (const t of ctx.history) {
      messages.push({
        role: 'assistant',
        content: (t.modelContent as Block[] | undefined) ?? [
          { type: 'tool_use', id: t.callId, name: t.call.name, input: t.call.input },
        ],
      });
      messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: t.callId,
            content: JSON.stringify({
              ok: t.result.ok,
              summary: t.result.summary,
              data: t.result.data ?? null,
            }),
            is_error: !t.result.ok,
          },
          { type: 'text', text: t.stateTextAfter },
        ],
      });
    }
    return messages;
  }

  async decide(ctx: AgentContext): Promise<AgentDecision> {
    const res = await this.client.beta.messages.create({
      model: this.o.model,
      max_tokens: this.o.maxTokens ?? 8000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: this.o.effort },
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      system: AGENT_SYSTEM_PROMPT,
      tools: this.tools,
      messages: this.buildMessages(ctx),
    } as Anthropic.Beta.Messages.MessageCreateParamsNonStreaming);

    const usage = { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
    if (res.stop_reason === 'refusal')
      return { call: null, callId: 'refusal', usage, note: 'Model declined; stopping safely.' };
    if (res.stop_reason === 'max_tokens')
      return {
        call: null,
        callId: 'max_tokens',
        usage,
        note: 'Model output limit reached; stopping safely.',
      };
    const tu = res.content.find((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === 'tool_use');
    const text = res.content
      .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join(' ')
      .slice(0, 200);
    if (!tu)
      return {
        call: null,
        callId: res.id,
        usage,
        modelContent: res.content,
        note: text || 'Model chose to stop.',
      };
    if (!(TOOL_NAMES as readonly string[]).includes(tu.name))
      return { call: null, callId: tu.id, usage, note: `Model asked for unknown tool ${tu.name}` };
    return {
      call: { name: tu.name as ToolName, input: (tu.input ?? {}) as Record<string, unknown> },
      callId: tu.id,
      modelContent: res.content,
      usage,
      note: text || undefined,
    };
  }
}
