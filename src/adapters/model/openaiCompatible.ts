import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AgentContext, AgentDecision, AgentModel } from '../../domain/interfaces.ts';
import { TOOL_NAMES, type ToolName } from '../../domain/types.ts';
import { AGENT_SYSTEM_PROMPT, AGENT_TASK_TEXT, toolSpecs } from '../../application/agentPrompt.ts';

/**
 * Provider-neutral LLM adapter for any server that implements the widely used OpenAI-style
 * `POST {baseUrl}/chat/completions` API with function/tool calling: Ollama (`/v1`), llama.cpp `llama-server`,
 * LM Studio, vLLM, LocalAI, and hosted services that expose the same API. Free local models are the default.
 *
 * Plain `fetch`, no vendor SDK. The base URL comes only from configuration (never from data or the model);
 * redirects are refused, responses are size- and time-bounded, and the optional API key is sent only as a header.
 */
export interface OpenAICompatibleOptions {
  baseUrl: string; // e.g. http://127.0.0.1:11434/v1
  model: string; // e.g. qwen2.5:3b
  apiKey?: string;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  /** Sent as `reasoning_effort` only when set (reasoning models such as qwen3). */
  reasoningEffort?: string;
}

type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

const MAX_RESPONSE_BYTES = 1024 * 1024;
export const SUPERSEDED_STATE =
  '(Older state snapshot omitted; the latest state follows the most recent tool result.)';

export class LlmEndpointError extends Error {}

export class OpenAICompatibleModel implements AgentModel {
  readonly id: string;
  readonly kind = 'llm' as const;
  readonly label: string;
  private endpoint: URL;
  private tools: {
    type: 'function';
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[];

  constructor(private o: OpenAICompatibleOptions) {
    const base = new URL(o.baseUrl.endsWith('/') ? o.baseUrl : `${o.baseUrl}/`);
    if (!['http:', 'https:'].includes(base.protocol)) throw new Error('LLM base URL must be http(s)');
    this.endpoint = new URL('chat/completions', base);
    this.id = `openai-compatible:${o.model}@${base.host}`;
    this.label = `Local LLM ${o.model}`;
    this.tools = toolSpecs().map((t) => ({ type: 'function', function: t }));
  }

  /**
   * Rebuilds the conversation from stored turns. Only the latest state snapshot is sent in full; older ones are
   * replaced by a short marker. Local servers often run with a small context window (Ollama: 4,096 tokens) and
   * may drop the oldest messages when a prompt exceeds it; repeating every snapshot risked pushing real history out.
   */
  buildMessages(ctx: AgentContext): ChatMessage[] {
    const messages: ChatMessage[] = [
      { role: 'system', content: AGENT_SYSTEM_PROMPT },
      { role: 'user', content: `${AGENT_TASK_TEXT}\n\n${ctx.initialStateText}` },
    ];
    ctx.history.forEach((t, i) => {
      const stored = t.modelContent as ChatMessage | undefined;
      const assistant: ChatMessage =
        stored && stored.role === 'assistant' && stored.tool_calls?.length
          ? stored
          : {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: t.callId,
                  type: 'function',
                  function: { name: t.call.name, arguments: JSON.stringify(t.call.input) },
                },
              ],
            };
      messages.push(assistant);
      messages.push({
        role: 'tool',
        tool_call_id: t.callId,
        content: JSON.stringify({ ok: t.result.ok, summary: t.result.summary, data: t.result.data ?? null }),
      });
      const latest = i === ctx.history.length - 1;
      messages.push({ role: 'user', content: latest ? t.stateTextAfter : SUPERSEDED_STATE });
    });
    return messages;
  }

  async decide(ctx: AgentContext): Promise<AgentDecision> {
    const body = {
      model: this.o.model,
      messages: this.buildMessages(ctx),
      tools: this.tools,
      tool_choice: 'auto',
      parallel_tool_calls: false,
      temperature: this.o.temperature ?? 0,
      max_tokens: this.o.maxTokens ?? 512,
      stream: false,
      ...(this.o.reasoningEffort ? { reasoning_effort: this.o.reasoningEffort } : {}),
    };
    const json = await this.post(body);
    const choice = (
      json.choices as { message?: Record<string, unknown>; finish_reason?: string }[] | undefined
    )?.[0];
    if (!choice?.message) throw new LlmEndpointError('LLM response has no choices[0].message');
    const usageRaw = json.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
    const usage = {
      inputTokens: usageRaw?.prompt_tokens ?? 0,
      outputTokens: usageRaw?.completion_tokens ?? 0,
    };
    const msg = choice.message as { content?: string | null; tool_calls?: ToolCall[] };
    const text = typeof msg.content === 'string' ? msg.content.trim() : '';

    let call = msg.tool_calls?.find((c) => c?.type === 'function' || c?.function);
    let parsedFromText = false;
    if (!call && text) {
      // Some small local models emit the call as JSON text instead of structured tool_calls.
      const t = extractToolCallFromText(text);
      if (t) {
        call = {
          id: `call_${randomUUID()}`,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.arguments) },
        };
        parsedFromText = true;
      }
    }
    const note = text && !parsedFromText ? text.slice(0, 200) : undefined;
    if (!call) {
      return {
        call: null,
        callId: `stop_${randomUUID()}`,
        usage,
        note: note ?? `Model stopped (${choice.finish_reason ?? 'no tool call'}).`,
      };
    }
    const name = call.function?.name;
    if (!name || !(TOOL_NAMES as readonly string[]).includes(name)) {
      // Never guess: an unknown tool name ends the run safely and is reported.
      return {
        call: null,
        callId: call.id ?? 'unknown',
        usage,
        note: `Model requested an unknown tool "${String(name).slice(0, 40)}"; stopping safely.`,
      };
    }
    let input: Record<string, unknown>;
    try {
      const raw = call.function.arguments;
      input = raw && raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (typeof input !== 'object' || input === null || Array.isArray(input)) input = {};
    } catch {
      return {
        call: null,
        callId: call.id,
        usage,
        note: 'Model produced unparseable tool arguments; stopping safely.',
      };
    }
    const callId = call.id || `call_${randomUUID()}`;
    const normalized: ChatMessage = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: callId, type: 'function', function: { name, arguments: JSON.stringify(input) } }],
    };
    return {
      call: { name: name as ToolName, input },
      callId,
      modelContent: normalized,
      usage,
      note: parsedFromText ? 'tool call parsed from text output' : note,
    };
  }

  /**
   * POST via node:http(s) rather than fetch: in our Node/fetch setup we observed a 300-second timeout waiting for
   * response headers, shorter than a CPU-only local model can need for one reply. Our own timeout (`timeoutMs`)
   * applies instead.
   */
  private async post(body: unknown): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.o.apiKey) headers.authorization = `Bearer ${this.o.apiKey}`;
    let res: { status: number; text: string };
    try {
      res = await postJson(this.endpoint, headers, JSON.stringify(body), this.o.timeoutMs ?? 120_000);
    } catch (e) {
      if (e instanceof LlmEndpointError) throw e;
      throw new LlmEndpointError(
        `LLM endpoint unreachable at ${this.endpoint.origin}: ${(e as Error).message}`,
      );
    }
    const text = res.text;
    if (res.status < 200 || res.status >= 300) {
      let detail = text.slice(0, 200);
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string };
        detail = typeof j.error === 'string' ? j.error : (j.error?.message ?? detail);
      } catch {
        /* keep raw snippet */
      }
      throw new LlmEndpointError(`LLM endpoint returned HTTP ${res.status}: ${detail}`);
    }
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new LlmEndpointError('LLM endpoint returned non-JSON');
    }
  }
}

/** One bounded JSON POST. Redirects are refused (never followed); the body is size-limited; one overall timeout. */
function postJson(
  url: URL,
  headers: Record<string, string>,
  payload: string,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      url,
      { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(payload) } },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new LlmEndpointError(`LLM endpoint redirected (HTTP ${status}); redirects are refused`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy(new LlmEndpointError('LLM response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    const timer = setTimeout(
      () => req.destroy(new Error(`no response within ${Math.round(timeoutMs / 1000)} s`)),
      timeoutMs,
    );
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.on('close', () => clearTimeout(timer));
    req.end(payload);
  });
}

async function readBounded(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new LlmEndpointError('LLM response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Finds a {"name": ..., "arguments"|"parameters": {...}} object in model text (fenced or bare). */
export function extractToolCallFromText(
  text: string,
): { name: string; arguments: Record<string, unknown> } | null {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.push(m[1]!);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
  for (const c of candidates) {
    try {
      const j = JSON.parse(c) as { name?: unknown; arguments?: unknown; parameters?: unknown };
      const args = j.arguments ?? j.parameters ?? {};
      if (
        typeof j.name === 'string' &&
        (TOOL_NAMES as readonly string[]).includes(j.name) &&
        typeof args === 'object' &&
        args !== null
      )
        return { name: j.name, arguments: args as Record<string, unknown> };
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

/**
 * Lists models served at an OpenAI-compatible endpoint (`GET {baseUrl}/models`). Used for free-first auto selection.
 * Returns null when the endpoint is unreachable.
 */
export async function listOpenAICompatibleModels(
  baseUrl: string,
  apiKey?: string,
  timeoutMs = 8_000,
): Promise<string[] | null> {
  try {
    const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    const res = await fetch(new URL('models', base), {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const j = JSON.parse(await readBounded(res)) as { data?: { id?: string }[] };
    return (j.data ?? []).map((m) => m.id ?? '').filter(Boolean);
  } catch {
    return null;
  }
}
