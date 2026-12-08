import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Any Fastify instance regardless of server/logger generics (the app uses a pino logger instance). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFastify = FastifyInstance<any, any, any, any, any>;

/**
 * HTTP hardening shared by the app API and the DEMO provider.
 *
 * - Security headers: JSON APIs never render HTML, so the CSP denies everything and forbids framing (clickjacking).
 * - Admission control ("waiting room"): bounded in-flight requests; overflow gets 503 + Retry-After instead of
 *   degrading everyone. Long-lived streams are exempt and limited separately.
 * - Connection limiter for server-sent events (per client and total).
 * - TTL cache with single-flight, so bursts of identical chain-heavy reads cost one RPC round trip.
 *
 * Not a DDoS defence on its own: volumetric attacks need network-level protection (CDN / WAF) in front.
 */

export const API_SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

export function registerSecurityHeaders(app: AnyFastify) {
  app.addHook('onSend', async (_req, reply, payload) => {
    for (const [k, v] of Object.entries(API_SECURITY_HEADERS)) reply.header(k, v);
    if (!reply.getHeader('cache-control')) reply.header('cache-control', 'no-store');
    return payload;
  });
}

const ADMITTED = Symbol('admitted');
type Tagged = FastifyRequest & { [ADMITTED]?: boolean };

export interface AdmissionOptions {
  maxInFlight: number;
  retryAfterSec: number;
  /** Requests that bypass admission (health checks, long-lived streams with their own limiter). */
  exempt?: (req: FastifyRequest) => boolean;
}

/** Waiting room for the API: at most `maxInFlight` concurrent requests; the rest are told when to come back. */
export function registerAdmissionControl(app: AnyFastify, o: AdmissionOptions) {
  let inFlight = 0;
  const release = (req: Tagged) => {
    if (req[ADMITTED]) {
      req[ADMITTED] = false;
      inFlight--;
    }
  };
  app.addHook('onRequest', async (req: Tagged, reply) => {
    if (o.exempt?.(req)) return;
    if (inFlight >= o.maxInFlight) {
      reply.header('retry-after', String(o.retryAfterSec));
      return reply.code(503).send({
        error: 'busy',
        message: 'The server is busy. You are in the waiting room; please retry shortly.',
        retryAfterSec: o.retryAfterSec,
      });
    }
    inFlight++;
    req[ADMITTED] = true;
  });
  app.addHook('onResponse', async (req: Tagged) => release(req));
  app.addHook('onRequestAbort', async (req: Tagged) => release(req));
  return { inFlight: () => inFlight };
}

/** Caps concurrent long-lived connections per client key and in total. */
export class ConnectionLimiter {
  private perKey = new Map<string, number>();
  private total = 0;
  constructor(
    private maxPerKey: number,
    private maxTotal: number,
  ) {}

  /** Returns a release function, or null when a limit is reached. */
  tryAcquire(key: string): (() => void) | null {
    const n = this.perKey.get(key) ?? 0;
    if (n >= this.maxPerKey || this.total >= this.maxTotal) return null;
    this.perKey.set(key, n + 1);
    this.total++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total--;
      const m = (this.perKey.get(key) ?? 1) - 1;
      if (m <= 0) this.perKey.delete(key);
      else this.perKey.set(key, m);
    };
  }

  get size() {
    return this.total;
  }
}

/** Short-lived cache with single-flight: concurrent misses for the same key share one loader call. */
export class TtlCache<T> {
  private entries = new Map<string, { at: number; value: Promise<T> }>();
  constructor(
    private ttlMs: number,
    private maxEntries = 500,
  ) {}

  get(key: string, loader: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.value;
    const value = loader().catch((e) => {
      this.entries.delete(key); // never cache failures
      throw e;
    });
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { at: now, value });
    return value;
  }

  invalidate(prefix = '') {
    for (const k of this.entries.keys()) if (k.startsWith(prefix)) this.entries.delete(k);
  }
}

/**
 * Request logging without query strings. Report-access challenges carry a signature, nonce and expiry in the URL;
 * Fastify's default request log would record them. Use with `disableRequestLogging: true`.
 */
export function registerSafeRequestLogging(app: AnyFastify) {
  app.addHook('onResponse', async (req, reply) => {
    req.log.info(
      {
        method: req.method,
        path: safePath(req.url),
        statusCode: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
      },
      'request completed',
    );
  });
}

/** Strips the query string (and fragment) so credentials in URLs never reach logs. */
export const safePath = (url: string) => url.split(/[?#]/)[0] ?? '';

/** Route-level rate limit configs (per client IP), used with @fastify/rate-limit. */
export const RATE = {
  auth: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  agent: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  attack: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  chainList: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  chainDetail: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  report: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  stream: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  providerQuote: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  providerReport: { rateLimit: { max: 30, timeWindow: '1 minute' } },
} as const;
