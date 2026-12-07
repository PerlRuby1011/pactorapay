import { createServer, type IncomingMessage, type Server } from 'node:http';

/**
 * TEST-ONLY mock of an OpenAI-compatible chat-completions server. It is scripted, not AI: it exists to test the
 * adapter's wire format and the workflow's guards without downloading or paying for a model.
 */
export type Reply =
  | { toolCall: { name: string; arguments: Record<string, unknown>; id?: string }; content?: string }
  | { content: string }
  | { status: number; error: string };

export interface MockLlm {
  baseUrl: string;
  requests: {
    messages: { role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string }[];
    tools: unknown[];
    model: string;
  }[];
  close(): Promise<void>;
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let s = '';
    req.on('data', (d) => (s += d));
    req.on('end', () => resolve(s));
  });

export async function startMockLlm(
  policy: (req: MockLlm['requests'][number], n: number) => Reply,
  models = ['mock-model'],
): Promise<MockLlm> {
  const requests: MockLlm['requests'] = [];
  const srv: Server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model' })) }));
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const body = JSON.parse(await readBody(req));
      requests.push(body);
      const r = policy(body, requests.length);
      if ('status' in r) {
        res.writeHead(r.status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: r.error } }));
      }
      const message =
        'toolCall' in r
          ? {
              role: 'assistant',
              content: r.content ?? '',
              tool_calls: [
                {
                  id: r.toolCall.id ?? `call_${requests.length}`,
                  type: 'function',
                  function: { name: r.toolCall.name, arguments: JSON.stringify(r.toolCall.arguments) },
                },
              ],
            }
          : { role: 'assistant', content: r.content };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          id: `chatcmpl-${requests.length}`,
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message, finish_reason: 'toolCall' in r ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }),
      );
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

/** Reads the state summary and allowed tools that the workflow appends to the latest user message. */
export function lastState(req: MockLlm['requests'][number]): {
  summary: Record<string, unknown>;
  allowed: string[];
} {
  const users = req.messages.filter((m) => m.role === 'user');
  const text = String(users.at(-1)?.content ?? '');
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('\nAllowed now:'));
  const allowed = (text.split('Allowed now:')[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { summary: JSON.parse(json), allowed };
}
