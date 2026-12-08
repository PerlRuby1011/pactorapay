import { describe, expect, it } from 'vitest';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, toHex, type Hex } from 'viem';
import {
  InvoiceState,
  QUOTE_TYPE_STRING,
  REPORT_TYPE_STRING,
  Reason,
  type InvoiceView,
} from '@proofpay/core';
import { previewClassification, situation, type SituationInput } from '../src/domain/rules.ts';
import { ToolInputSchemas, sanitizeUntrusted } from '../src/application/agentTools.ts';
import { RuleBasedModel } from '../src/adapters/model/ruleBased.ts';
import { openDb, backupDb, bindScope, currentSchemaVersion } from '../src/adapters/db/sqlite.ts';
import { SqliteLeases, SqliteOperationRepository } from '../src/adapters/db/repositories.ts';
import { ROOT } from '../src/config.ts';

const AGENT = '0x00000000000000000000000000000000000000a9' as Hex;
const rid = (s: string) => keccak256(toHex(s));

function invoice(over: Partial<InvoiceView> = {}): InvoiceView {
  return {
    id: 1n,
    buyer: '0x0000000000000000000000000000000000000001',
    state: InvoiceState.Funded,
    stateName: 'Funded',
    terms: {
      supplier: '0x0000000000000000000000000000000000000002',
      reviewer: '0x0000000000000000000000000000000000000003',
      provider: '0x0000000000000000000000000000000000000004',
      providerSigner: '0x0000000000000000000000000000000000000005',
      principal: 20_000_000n,
      shipmentId: rid('s'),
      evidenceType: rid('t'),
      minTempTenthsC: 20,
      maxTempTenthsC: 80,
      coverageStart: 1000n,
      coverageEnd: 2000n,
      settlementDeadline: 10_000n,
      maxReportAge: 500,
      reviewWindow: 100,
      reviewPolicy: 3,
      reviewTimeoutOutcome: 0,
    },
    reviewReasons: 0,
    reviewRequestedAt: 0n,
    budgetDeposited: 500_000n,
    budgetSpent: 0n,
    budgetWithdrawn: 0n,
    unusedBudget: 500_000n,
    grant: {
      agent: AGENT,
      actions: 7,
      version: 1,
      expiry: 9_000n,
      perPurchaseCap: 200_000n,
      totalCap: 500_000n,
      spent: 0n,
    },
    ...over,
  };
}
const base = (o: Partial<SituationInput> = {}): SituationInput => ({
  invoice: invoice(),
  nowSec: 3000n,
  agent: AGENT,
  latestQuote: null,
  ops: [],
  chainPurchases: [],
  reports: [],
  fetchFailures: 0,
  ...o,
});
const quote = (requestId: Hex, over: Record<string, unknown> = {}) => ({
  requestId,
  invoiceId: 1n,
  signature: '0x' as Hex,
  createdAt: 0,
  quote: {
    invoiceId: 1n,
    shipmentId: rid('s'),
    evidenceType: rid('t'),
    provider: invoice().terms.provider,
    signer: invoice().terms.providerSigner,
    agent: AGENT,
    grantVersion: 1,
    price: 100_000n,
    requestId,
    expiry: 5000n,
    ...over,
  },
});

describe('canonical schemas', () => {
  it('EIP-712 type strings match the Solidity source exactly', () => {
    const sol = readFileSync(join(ROOT, 'contracts/src/ProofPayTypes.sol'), 'utf8');
    expect(sol).toContain(`"${QUOTE_TYPE_STRING}"`);
    expect(sol).toContain(`"${REPORT_TYPE_STRING}"`);
  });
});

describe('situation rules (who may do what next)', () => {
  it('offers only get_quote when evidence is missing', () => {
    const s = situation(base());
    expect(s.allowedTools).toContain('get_quote');
    expect(s.allowedTools).not.toContain('purchase_evidence');
  });

  it('offers purchase only for a valid, unused quote within caps', () => {
    expect(situation(base({ latestQuote: quote(rid('a')) })).allowedTools).toContain('purchase_evidence');
    expect(situation(base({ latestQuote: quote(rid('a'), { price: 300_000n }) })).allowedTools).not.toContain(
      'purchase_evidence',
    );
    expect(situation(base({ latestQuote: quote(rid('a'), { grantVersion: 0 }) })).allowedTools).not.toContain(
      'purchase_evidence',
    );
    expect(situation(base({ latestQuote: quote(rid('a'), { expiry: 3010n }) })).allowedTools).not.toContain(
      'purchase_evidence',
    );
  });

  it('never offers a new purchase while one is in flight (journal) — no duplicate payment', () => {
    const op = { opKey: 'purchase:x', kind: 'purchase', status: 'unknown' } as never;
    const s = situation(base({ ops: [op], latestQuote: quote(rid('b')) }));
    expect(s.allowedTools).not.toContain('purchase_evidence');
    expect(s.allowedTools).not.toContain('get_quote');
  });

  it('never offers a new purchase when chain shows a paid, unsubmitted report even if the journal is empty', () => {
    const s = situation(
      base({
        invoice: invoice({ state: InvoiceState.EvidenceRequested }),
        chainPurchases: [{ requestId: rid('c'), grantVersion: 1, reportSubmitted: false }],
      }),
    );
    expect(s.allowedTools).toEqual(expect.arrayContaining(['fetch_report']));
    expect(s.allowedTools).not.toContain('get_quote');
    expect(s.allowedTools).not.toContain('purchase_evidence');
  });

  it('stops offering fetch after repeated failures and allows escalation', () => {
    const s = situation(
      base({
        invoice: invoice({ state: InvoiceState.EvidenceRequested }),
        chainPurchases: [{ requestId: rid('c'), grantVersion: 1, reportSubmitted: false }],
        fetchFailures: 3,
      }),
    );
    expect(s.allowedTools).not.toContain('fetch_report');
    expect(s.allowedTools).toContain('request_review');
  });

  it('revoked or expired grant leaves only read-only tools', () => {
    const revoked = invoice({
      grant: { ...invoice().grant, agent: '0x0000000000000000000000000000000000000000', version: 2 },
    });
    expect(situation(base({ invoice: revoked })).allowedTools.sort()).toEqual([
      'explain',
      'get_invoice',
      'list_missing_evidence',
    ]);
    expect(situation(base({ nowSec: 9_001n })).allowedTools).not.toContain('get_quote');
  });

  it('after the settlement deadline no spending tool is offered', () => {
    expect(
      situation(
        base({ nowSec: 10_001n, invoice: invoice({ grant: { ...invoice().grant, expiry: 20_000n } }) }),
      ).allowedTools,
    ).not.toContain('get_quote');
  });

  it('terminal invoices allow nothing but reading', () => {
    expect(
      situation(
        base({ invoice: invoice({ state: InvoiceState.Released, stateName: 'Released' }) }),
      ).allowedTools.sort(),
    ).toEqual(['explain', 'get_invoice']);
  });

  it('preview classification mirrors contract reasons', () => {
    const r = {
      observedMinTenthsC: 30,
      observedMaxTenthsC: 90,
      coverageStart: 1100n,
      coverageEnd: 2000n,
      issuedAt: 2100n,
    } as never;
    expect(previewClassification(invoice(), r, 3000n)).toBe(
      Reason.EXCURSION | Reason.COVERAGE_GAP | Reason.STALE,
    );
  });
});

describe('agent tool boundary', () => {
  it('rejects extra or invented arguments (e.g. a payee) at the schema', () => {
    expect(ToolInputSchemas.purchase_evidence.safeParse({ requestId: rid('a'), payee: AGENT }).success).toBe(
      false,
    );
    expect(ToolInputSchemas.get_quote.safeParse({ provider: 'https://evil.example' }).success).toBe(false);
    expect(ToolInputSchemas.request_review.safeParse({ reason: 'release_funds' }).success).toBe(false);
  });

  it('sanitizes untrusted provider text (control chars, bidi overrides, length)', () => {
    const s = sanitizeUntrusted(
      'a' + String.fromCharCode(0) + 'b' + String.fromCharCode(0x202e) + 'c' + 'x'.repeat(2000),
    );
    expect(s.includes(String.fromCharCode(0)) || s.includes(String.fromCharCode(0x202e))).toBe(false);
    expect(s.length).toBe(800);
  });

  it('rule-based fallback is labelled and never invents tools', async () => {
    const m = new RuleBasedModel();
    expect(m.id).toBe('rule-based-fallback');
    const d = await m.decide({
      invoiceSummary: { validQuote: { requestId: rid('q') } },
      allowedTools: ['get_invoice', 'purchase_evidence'],
      history: [],
      initialStateText: '',
    });
    expect(d.call).toEqual({ name: 'purchase_evidence', input: { requestId: rid('q') } });
  });
});

describe('SQLite storage', () => {
  it('migrations are idempotent and versioned', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-db-'));
    const db = openDb(join(dir, 'a.db'));
    db.close();
    const db2 = openDb(join(dir, 'a.db'));
    const v = db2.prepare('SELECT MAX(version) v FROM schema_migrations').get() as { v: number };
    expect(v.v).toBe(currentSchemaVersion());
    expect((db2.pragma('journal_mode', { simple: true }) as string).toLowerCase()).toBe('wal');
    expect(db2.pragma('foreign_keys', { simple: true })).toBe(1);
    db2.close();
  });

  it('op keys are unique (idempotency) and leases are exclusive', () => {
    const db = openDb(':memory:');
    const ops = new SqliteOperationRepository(db);
    const op = {
      opKey: 'purchase:1',
      kind: 'purchase' as const,
      invoiceId: 1n,
      requestId: rid('a'),
      from: AGENT,
      threadId: null,
    };
    ops.insertPlanned(op);
    expect(() => ops.insertPlanned(op)).toThrow();
    const leases = new SqliteLeases(db);
    expect(leases.acquire('invoice:1', 'w1', 60_000)).toBe(true);
    expect(leases.acquire('invoice:1', 'w2', 60_000)).toBe(false);
    expect(leases.acquire('invoice:1', 'w1', 60_000)).toBe(true); // renew by owner
    leases.release('invoice:1', 'w1');
    expect(leases.acquire('invoice:1', 'w2', 60_000)).toBe(true);
    expect(leases.acquire('invoice:2', 'w3', -1)).toBe(true); // already expired lease
    expect(leases.acquire('invoice:2', 'w4', 60_000)).toBe(true); // can be taken over
  });

  it('a database is bound to one chain + contract and refuses another (no mixed journals)', () => {
    const db = openDb(':memory:');
    bindScope(db, '31337:0xAbc');
    expect(() => bindScope(db, '31337:0xabc')).not.toThrow(); // case-insensitive address
    expect(() => bindScope(db, '44005:0xAbc')).toThrow(/belongs to/);
  });

  it('online backup and restore preserve the journal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-bk-'));
    const db = openDb(join(dir, 'live.db'));
    new SqliteOperationRepository(db).insertPlanned({
      opKey: 'k',
      kind: 'submit',
      invoiceId: 7n,
      requestId: null,
      from: AGENT,
      threadId: 't',
    });
    await backupDb(db, join(dir, 'backup.db'));
    db.close();
    const restored = openDb(join(dir, 'backup.db'));
    expect(new SqliteOperationRepository(restored).get('k')?.invoiceId).toBe(7n);
    restored.close();
  });
});
