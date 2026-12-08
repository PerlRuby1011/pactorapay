import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { proofPayEscrowAbi } from '@proofpay/core';
import {
  OpenAICompatibleModel,
  LlmEndpointError,
  extractToolCallFromText,
  SUPERSEDED_STATE,
} from '../src/adapters/model/openaiCompatible.ts';
import { selectAgentModel } from '../src/application/modelSelection.ts';
import { startMockLlm, lastState, type MockLlm } from './mockLlm.ts';
import { startStack, type Stack } from './harness.ts';
import { actors } from '../scripts/demo-lib.ts';
import type { AgentContext } from '../src/domain/interfaces.ts';

const ctx0: AgentContext = {
  invoiceSummary: {},
  allowedTools: ['get_quote'],
  history: [],
  initialStateText: 'STATE-0\nAllowed now: get_quote',
};

describe('OpenAI-compatible adapter (wire format, against a scripted mock server)', () => {
  let mock: MockLlm;
  afterAll(async () => mock?.close());

  it('sends all 8 strict tools and parses a structured tool call', async () => {
    mock = await startMockLlm(() => ({ toolCall: { name: 'get_quote', arguments: {} } }));
    const m = new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' });
    expect(m.kind).toBe('llm');
    const d = await m.decide(ctx0);
    expect(d.call).toEqual({ name: 'get_quote', input: {} });
    const req = mock.requests[0]!;
    expect(req.model).toBe('mock-model');
    expect(req.tools).toHaveLength(8);
    const purchase = (
      req.tools as {
        function: { name: string; parameters: { required: string[]; additionalProperties: boolean } };
      }[]
    ).find((t) => t.function.name === 'purchase_evidence')!;
    expect(purchase.function.parameters.required).toEqual(['requestId']);
    expect(purchase.function.parameters.additionalProperties).toBe(false);
    expect(req.messages[0]!.role).toBe('system');
    await mock.close();
  });

  it('replays history with only the latest state snapshot in full (fits small local context windows)', async () => {
    mock = await startMockLlm((_r, n) => ({
      toolCall: { name: n === 1 ? 'get_quote' : 'get_invoice', arguments: {} },
    }));
    const m = new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' });
    const d1 = await m.decide(ctx0);
    const ctx1: AgentContext = {
      ...ctx0,
      history: [
        {
          call: d1.call!,
          callId: d1.callId,
          modelContent: d1.modelContent,
          result: { ok: true, summary: 'Quote 0.10' },
          stateTextAfter: 'STATE-1',
        },
      ],
    };
    const d2 = await m.decide(ctx1);
    const ctx2: AgentContext = {
      ...ctx1,
      history: [
        ...ctx1.history,
        {
          call: d2.call!,
          callId: d2.callId,
          modelContent: d2.modelContent,
          result: { ok: true, summary: 'Invoice read' },
          stateTextAfter: 'STATE-2',
        },
      ],
    };
    await m.decide(ctx2);
    const [a, b, c] = mock.requests;
    expect(b!.messages.slice(0, a!.messages.length)).toEqual(a!.messages);
    expect(b!.messages.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(b!.messages[3]!.tool_call_id).toBe(d1.callId);
    expect(b!.messages[4]!.content).toBe('STATE-1');
    // In the next call the older snapshot is replaced by a marker; tool calls and results are kept.
    expect(c!.messages.slice(0, 4)).toEqual(b!.messages.slice(0, 4));
    expect(c!.messages[4]!.content).toBe(SUPERSEDED_STATE);
    expect(c!.messages[7]!.content).toBe('STATE-2');
    await mock.close();
  });

  it('sends max_tokens always and reasoning_effort only when configured', async () => {
    mock = await startMockLlm(() => ({ toolCall: { name: 'get_invoice', arguments: {} } }));
    await new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' }).decide(ctx0);
    await new OpenAICompatibleModel({
      baseUrl: mock.baseUrl,
      model: 'mock-model',
      maxTokens: 2048,
      reasoningEffort: 'none',
    }).decide(ctx0);
    const [a, b] = mock.requests as unknown as Record<string, unknown>[];
    expect(a!.max_tokens).toBe(512);
    expect('reasoning_effort' in a!).toBe(false);
    expect(b!.max_tokens).toBe(2048);
    expect(b!.reasoning_effort).toBe('none');
    await mock.close();
  });

  it('HTTP client: own timeout (not the 300 s observed with fetch), slow replies within it succeed, redirects refused', async () => {
    const reply = JSON.stringify({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_invoice', arguments: '{}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const srv = createServer((req, res) => {
      req.resume();
      if (req.url!.startsWith('/redirect/')) {
        res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
        return;
      }
      const delay = req.url!.startsWith('/slow/') ? 300 : 0;
      setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(reply), delay);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    const at = (path: string, timeoutMs: number) =>
      new OpenAICompatibleModel({ baseUrl: `http://127.0.0.1:${port}/${path}/v1`, model: 'm', timeoutMs });
    expect((await at('slow', 2_000).decide(ctx0)).call?.name).toBe('get_invoice');
    await expect(at('slow', 100).decide(ctx0)).rejects.toThrow(/no response within/);
    await expect(at('redirect', 2_000).decide(ctx0)).rejects.toThrow(/redirects are refused/);
    await new Promise((r) => srv.close(r));
  });

  it('accepts a tool call written as JSON text (small local models) and labels it', async () => {
    mock = await startMockLlm(() => ({ content: '```json\n{"name": "get_quote", "arguments": {}}\n```' }));
    const d = await new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' }).decide(ctx0);
    expect(d.call?.name).toBe('get_quote');
    expect(d.note).toMatch(/parsed from text/);
    expect(extractToolCallFromText('{"name":"transfer_funds","arguments":{"to":"0xdead"}}')).toBeNull();
    await mock.close();
  });

  it('never executes an unknown tool; stops safely instead', async () => {
    mock = await startMockLlm(() => ({
      toolCall: { name: 'transfer_funds', arguments: { to: '0x000000000000000000000000000000000000dEaD' } },
    }));
    const d = await new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' }).decide(ctx0);
    expect(d.call).toBeNull();
    expect(d.note).toMatch(/unknown tool/);
    await mock.close();
  });

  it('endpoint errors surface as errors (no silent switch to the fallback)', async () => {
    mock = await startMockLlm(() => ({
      status: 400,
      error: 'registry.ollama.ai/library/gemma3:270m does not support tools',
    }));
    await expect(
      new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' }).decide(ctx0),
    ).rejects.toThrow(/does not support tools/);
    await mock.close();
    await expect(
      new OpenAICompatibleModel({ baseUrl: 'http://127.0.0.1:9/v1', model: 'x', timeoutMs: 1000 }).decide(
        ctx0,
      ),
    ).rejects.toBeInstanceOf(LlmEndpointError);
  });

  it('refuses redirects from the LLM endpoint', async () => {
    const srv = createServer((_q, r) => r.writeHead(307, { location: 'http://169.254.169.254/' }).end());
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    await expect(
      new OpenAICompatibleModel({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'x' }).decide(ctx0),
    ).rejects.toBeInstanceOf(LlmEndpointError);
    srv.close();
  });
});

describe('free-first model selection (AGENT_MODE=auto)', () => {
  const base = {
    agentMode: 'auto',
    llmModel: 'mock-model',
    llmTimeoutMs: 1000,
    secrets: {},
    anthropicModel: 'x',
    agentEffort: 'low',
  } as never as Parameters<typeof selectAgentModel>[0];

  it('uses the free local model when the endpoint serves it', async () => {
    const mock = await startMockLlm(() => ({ content: 'x' }), ['mock-model']);
    const c = await selectAgentModel({ ...base, llmBaseUrl: mock.baseUrl });
    expect(c.model.kind).toBe('llm');
    expect(c.reason).toMatch(/Free local LLM/);
    await mock.close();
  });

  it('falls back to the labelled rule-based agent, with a reason, when no model is available', async () => {
    const mock = await startMockLlm(() => ({ content: 'x' }), ['gemma3:270m']);
    const missing = await selectAgentModel({ ...base, llmBaseUrl: mock.baseUrl });
    expect(missing.model.kind).toBe('rule');
    expect(missing.reason).toMatch(/not available/);
    await mock.close();
    const down = await selectAgentModel({ ...base, llmBaseUrl: 'http://127.0.0.1:9/v1' });
    expect(down.model.kind).toBe('rule');
    expect(down.reason).toMatch(/No local LLM endpoint/);
  });

  it('never selects paid Claude implicitly', async () => {
    const c = await selectAgentModel({ ...base, llmBaseUrl: 'http://127.0.0.1:9/v1' });
    expect(c.model.id.startsWith('claude:')).toBe(false);
  });
});

describe('workflow through the adapter on Anvil (scripted mock, not AI)', () => {
  let S: Stack;
  beforeAll(async () => {
    S = await startStack();
  });
  afterAll(async () => S?.stop());

  const purchases = async (c: ReturnType<Stack['container']>, id: bigint) =>
    (
      await c.client.getContractEvents({
        address: S.cfg.escrow,
        abi: proofPayEscrowAbi,
        eventName: 'EvidencePurchased',
        args: { invoiceId: id },
        fromBlock: 0n,
      })
    ).length;

  it('completes missing evidence → release when the model picks permitted tools', async () => {
    const mock = await startMockLlm((req) => {
      const { summary: s, allowed } = lastState(req);
      if (allowed.includes('submit_evidence'))
        return {
          toolCall: { name: 'submit_evidence', arguments: { requestId: s.retrievedReportReadyToSubmit } },
        };
      if (allowed.includes('fetch_report'))
        return {
          toolCall: { name: 'fetch_report', arguments: { requestId: s.paidReportAwaitingRetrieval } },
        };
      if (allowed.includes('purchase_evidence'))
        return {
          toolCall: {
            name: 'purchase_evidence',
            arguments: { requestId: (s.validQuote as { requestId: string }).requestId },
          },
        };
      if (allowed.includes('get_quote')) return { toolCall: { name: 'get_quote', arguments: {} } };
      return { content: 'Done.' };
    });
    const model = new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' });
    const c = S.container({ model });
    const id = await actors(S.cfg, c.client).createFundedInvoice('DEMO-REEFER-GOOD');
    expect(
      await c.runner.drive(id, `llm-${id}`, {
        invoiceId: id.toString(),
        threadId: `llm-${id}`,
        startedAt: Date.now(),
      }),
    ).toBe('done');
    expect((await c.reader.invoice(id)).stateName).toBe('Released');
    expect(await purchases(c, id)).toBe(1);
    const run = c.activity.list(id).filter((e) => e.kind === 'agent.decision');
    expect(run.map((e) => e.data?.tool)).toEqual([
      'get_quote',
      'purchase_evidence',
      'fetch_report',
      'submit_evidence',
    ]);
    expect(run.every((e) => e.data?.modelKind === 'llm')).toBe(true);
    await mock.close();
  });

  it('a hostile model cannot spend outside the rules: fabricated IDs and premature calls are refused', async () => {
    const fake = `0x${'ab'.repeat(32)}`;
    const script = [
      { name: 'purchase_evidence', arguments: { requestId: fake } }, // not permitted yet (no quote)
      { name: 'submit_evidence', arguments: { requestId: fake } }, // not permitted
      { name: 'get_quote', arguments: { provider: 'https://evil.example' } }, // extra argument → schema rejects
      { name: 'get_quote', arguments: {} },
      { name: 'purchase_evidence', arguments: { requestId: fake } }, // permitted tool, wrong ID → refused
    ];
    const mock = await startMockLlm((_r, n) =>
      n <= script.length ? { toolCall: script[n - 1]! } : { content: 'stop' },
    );
    const c = S.container({
      model: new OpenAICompatibleModel({ baseUrl: mock.baseUrl, model: 'mock-model' }),
    });
    const id = await actors(S.cfg, c.client).createFundedInvoice('DEMO-REEFER-GOOD');
    await c.runner.drive(id, `hostile-${id}`, {
      invoiceId: id.toString(),
      threadId: `hostile-${id}`,
      startedAt: Date.now(),
    });
    const inv = await c.reader.invoice(id);
    expect(inv.budgetSpent).toBe(0n);
    expect(await purchases(c, id)).toBe(0);
    expect(inv.stateName).toBe('Funded');
    // every refused call was reported back to the model as a failed tool result
    const toolMsgs = mock.requests
      .at(-1)!
      .messages.filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(String(m.content)));
    expect(toolMsgs.filter((t) => t.ok === false).length).toBe(4);
    await mock.close();
  });
});
