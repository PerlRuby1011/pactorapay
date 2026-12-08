import { randomBytes } from 'node:crypto';
import { verifyTypedData, type Address, type Hex } from 'viem';
import {
  SignedQuoteWire,
  SignedReportWire,
  challengeMessage,
  eip712Types,
  hashRawLog,
  proofPayDomain,
  quoteFromWire,
  reportFromWire,
  pqVerifyReport,
  type PqAttestation,
} from '@proofpay/core';
import type { EvidenceProvider } from '../../domain/interfaces.ts';

const MAX_BYTES = 512 * 1024;

export interface HttpProviderOpts {
  /** The only origin this client will ever contact (from config, never from data or the model). */
  baseUrl: string;
  /** Audience string bound into challenges (provider's public origin). */
  audience: string;
  chainId: number;
  escrow: Address;
  expectedSigner: () => Promise<Address>; // invoice providerSigner read from chain
  /** Post-quantum attestation policy and pinned ML-DSA-65 key id (see packages/proofpay-core/src/pq.ts). */
  pq?: { policy: 'required' | 'optional' | 'off'; pinnedPublicKeyId?: Hex };
  timeoutMs?: number;
}

/**
 * HTTP client for the evidence provider. SSRF-safe by construction: fixed allowlisted origin, no redirects,
 * bounded response size and time, strict schema validation, local signature verification.
 */
export class HttpEvidenceProvider implements EvidenceProvider {
  private origin: string;
  constructor(private o: HttpProviderOpts) {
    const u = new URL(o.baseUrl);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('provider URL must be http(s)');
    this.origin = u.origin;
  }

  private async get(
    path: string,
    params: Record<string, string>,
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new Error('refusing cross-origin provider request');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
    });
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_BYTES) throw new Error('provider response too large');
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel();
        throw new Error('provider response too large');
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  async getQuote(invoiceId: bigint, agent: Address) {
    const { status, body } = await this.get('/quote', { invoiceId: invoiceId.toString(), agent });
    if (status !== 200)
      throw new Error(`provider quote failed: ${status} ${(body as { error?: string })?.error ?? ''}`);
    const w = SignedQuoteWire.parse(body);
    const quote = quoteFromWire(w.quote);
    const ok = await verifyTypedData({
      address: await this.o.expectedSigner(),
      domain: proofPayDomain(this.o.chainId, this.o.escrow),
      types: eip712Types,
      primaryType: 'EvidenceQuote',
      message: quote,
      signature: w.signature as Hex,
    });
    if (!ok) throw new Error('quote signature does not match the invoice provider signer');
    return { quote, signature: w.signature as Hex };
  }

  async fetchReport(invoiceId: bigint, requestId: Hex, sign: (m: string) => Promise<Hex>) {
    const nonce = randomBytes(16).toString('hex');
    const expiresAt = Math.floor(Date.now() / 1000) + 120;
    const message = challengeMessage({
      purpose: 'report-access',
      audience: this.o.audience,
      chainId: this.o.chainId,
      contract: this.o.escrow,
      invoiceId,
      requestId,
      nonce,
      expiresAt,
    });
    const signature = await sign(message);
    let res: { status: number; body: unknown };
    try {
      res = await this.get('/report', {
        invoiceId: invoiceId.toString(),
        requestId,
        nonce,
        expiresAt: String(expiresAt),
        signature,
      });
    } catch (e) {
      return { ok: false as const, reason: `provider unreachable: ${(e as Error).message}`, retryable: true };
    }
    if (res.status !== 200) {
      const err = (res.body as { error?: string })?.error ?? `http_${res.status}`;
      return {
        ok: false as const,
        reason: err,
        retryable: res.status === 402 || res.status >= 500 || res.status === 429,
      };
    }
    const parsed = SignedReportWire.safeParse(res.body);
    if (!parsed.success)
      return { ok: false as const, reason: 'report failed schema validation', retryable: false };
    const payload = parsed.data;
    const report = reportFromWire(payload.report);
    if (report.requestId !== requestId || report.invoiceId !== invoiceId)
      return { ok: false as const, reason: 'report is for a different request', retryable: false };
    if (hashRawLog(payload.rawLog.readings) !== report.rawDataHash)
      return { ok: false as const, reason: 'raw log does not match rawDataHash', retryable: false };
    const sigOk = await verifyTypedData({
      address: await this.o.expectedSigner(),
      domain: proofPayDomain(this.o.chainId, this.o.escrow),
      types: eip712Types,
      primaryType: 'TemperatureReport',
      message: report,
      signature: payload.signature as Hex,
    });
    if (!sigOk)
      return {
        ok: false as const,
        reason: 'report signature does not match provider signer',
        retryable: false,
      };
    const pq = this.o.pq;
    if (pq && pq.policy !== 'off') {
      const att = payload.pqAttestation;
      if (!att) {
        if (pq.policy === 'required')
          return {
            ok: false as const,
            reason: 'post-quantum attestation missing (required)',
            retryable: false,
          };
      } else {
        // An attestation that is present but invalid is always rejected (possible tampering), in any policy.
        const v = pqVerifyReport(report, att as PqAttestation, {
          chainId: this.o.chainId,
          escrow: this.o.escrow,
          pinnedPublicKeyId: pq.pinnedPublicKeyId!,
        });
        if (!v.ok)
          return {
            ok: false as const,
            reason: `post-quantum attestation invalid: ${v.reason}`,
            retryable: false,
          };
      }
    }
    return {
      ok: true as const,
      report: {
        requestId,
        invoiceId,
        report,
        signature: payload.signature as Hex,
        payload,
        fetchedAt: Date.now(),
      },
    };
  }
}
