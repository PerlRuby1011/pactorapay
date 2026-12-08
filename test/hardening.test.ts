import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import {
  ConnectionLimiter,
  TtlCache,
  registerAdmissionControl,
  registerSecurityHeaders,
} from '../src/adapters/http/hardening.ts';
import { startStack, type Stack } from './harness.ts';
import { actors } from '../scripts/demo-lib.ts';
import { buildAppServer } from '../services/app/main.ts';

describe('hardening primitives', () => {
  it('connection limiter caps per client and in total; release is idempotent', () => {
    const l = new ConnectionLimiter(2, 3);
    const a1 = l.tryAcquire('a')!;
    l.tryAcquire('a');
    expect(l.tryAcquire('a')).toBeNull(); // per-client cap
    l.tryAcquire('b');
    expect(l.tryAcquire('c')).toBeNull(); // total cap
    a1();
    a1(); // double release must not free two slots
    expect(l.size).toBe(2);
    expect(l.tryAcquire('c')).not.toBeNull();
    expect(l.tryAcquire('d')).toBeNull();
  });

  it('TTL cache is single-flight, expires, and never caches failures', async () => {
    const c = new TtlCache<number>(50);
    let calls = 0;
    const load = async () => (++calls, new Promise<number>((r) => setTimeout(() => r(calls), 10)));
    const [x, y] = await Promise.all([c.get('k', load), c.get('k', load)]);
    expect(calls).toBe(1);
    expect(x).toBe(y);
    await new Promise((r) => setTimeout(r, 60));
    await c.get('k', load);
    expect(calls).toBe(2);
    await expect(c.get('bad', async () => Promise.reject(new Error('rpc down')))).rejects.toThrow();
    expect(await c.get('bad', async () => 7)).toBe(7);
  });

  it('waiting room: requests beyond the in-flight limit get 503 + Retry-After, then succeed later', async () => {
    const app = Fastify();
    registerSecurityHeaders(app);
    const adm = registerAdmissionControl(app, { maxInFlight: 1, retryAfterSec: 3 });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));
    app.get('/slow', async () => (await slowGate, { ok: true }));
    app.get('/fast', async () => ({ ok: true }));
    const slow = app.inject({ method: 'GET', url: '/slow' });
    await new Promise((r) => setTimeout(r, 20));
    expect(adm.inFlight()).toBe(1);
    const busy = await app.inject({ method: 'GET', url: '/fast' });
    expect(busy.statusCode).toBe(503);
    expect(busy.headers['retry-after']).toBe('3');
    expect(busy.json().error).toBe('busy');
    releaseSlow();
    expect((await slow).statusCode).toBe(200);
    const ok = await app.inject({ method: 'GET', url: '/fast' });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['x-frame-options']).toBe('DENY');
    expect(String(ok.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(adm.inFlight()).toBe(0);
    await app.close();
  });
});

describe('hardened app server and agent waiting room (Anvil)', () => {
  let S: Stack;
  beforeAll(async () => {
    S = await startStack();
  });
  afterAll(async () => S?.stop());

  it('security headers on API responses; auth route is rate limited per client', async () => {
    const c = S.container();
    const app = await buildAppServer(c);
    const r = await app.inject({ method: 'GET', url: '/api/config' });
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['cache-control']).toBe('no-store');
    const codes: number[] = [];
    for (let i = 0; i < 22; i++)
      codes.push(
        (
          await app.inject({
            method: 'POST',
            url: '/api/auth/challenge',
            payload: { address: S.cfg.roles.buyer },
            remoteAddress: '10.0.0.9',
          })
        ).statusCode,
      );
    expect(codes.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
    await app.close();
  });

  it('live stream: per-client connection cap returns 429 with Retry-After', async () => {
    const c = S.container();
    const app = await buildAppServer(c);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const ctrls: AbortController[] = [];
    const open = async () => {
      const ctl = new AbortController();
      ctrls.push(ctl);
      return fetch(`http://127.0.0.1:${port}/api/invoices/1/events`, { signal: ctl.signal });
    };
    const ok = await Promise.all(Array.from({ length: 5 }, open));
    expect(ok.every((r) => r.status === 200)).toBe(true);
    expect(ok[0]!.headers.get('x-frame-options')).toBe('DENY');
    const sixth = await open();
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get('retry-after')).toBe('10');
    ctrls.forEach((c) => c.abort());
    await new Promise((r) => setTimeout(r, 100));
    await app.close();
  });

  it('agent waiting room: with capacity 1, a second run queues (position 1) and both complete in order', async () => {
    const c = S.container({ maxConcurrentRuns: 1 });
    const A = actors(S.cfg, c.client);
    const [i1, i2] = [
      await A.createFundedInvoice('DEMO-REEFER-GOOD'),
      await A.createFundedInvoice('DEMO-REEFER-GOOD'),
    ];
    const r1 = c.runner.start(i1);
    const r2 = c.runner.start(i2);
    expect(r1.queuePosition).toBe(0);
    expect(r2.queuePosition).toBe(1);
    expect(c.runner.queueDepth()).toBe(1);
    expect(c.activity.list(i2).some((e) => e.kind === 'workflow.waiting_room')).toBe(true);
    for (
      let k = 0;
      k < 600 && [i1, i2].some((i) => ['queued', 'running'].includes(c.runner.currentRun(i)!.status));
      k++
    )
      await new Promise((r) => setTimeout(r, 100));
    expect((await c.reader.invoice(i1)).stateName).toBe('Released');
    expect((await c.reader.invoice(i2)).stateName).toBe('Released');
    expect(c.runner.queueDepth()).toBe(0);
  });
});
