import { EventEmitter } from 'node:events';
import type { Address, Hex } from 'viem';
import { quoteFromWire, quoteToWire, reportFromWire, SignedReportWire } from '@proofpay/core';
import type { DB } from './sqlite.ts';
import type { ActivityLog, EvidenceRepository, OperationRepository } from '../../domain/interfaces.ts';
import type { ActivityEvent, Operation, StoredQuote, StoredReport } from '../../domain/types.ts';

type Row = Record<string, unknown>;

const toOp = (r: Row): Operation => ({
  opKey: r.op_key as string,
  kind: r.kind as Operation['kind'],
  invoiceId: BigInt(r.invoice_id as string),
  requestId: (r.request_id as Hex | null) ?? null,
  from: r.from_addr as Address,
  status: r.status as Operation['status'],
  txHash: (r.tx_hash as Hex | null) ?? null,
  nonce: (r.nonce as number | null) ?? null,
  rawTx: (r.raw_tx as Hex | null) ?? null,
  blockNumber: r.block_number ? BigInt(r.block_number as string) : null,
  blockHash: (r.block_hash as Hex | null) ?? null,
  errorCode: (r.error_code as string | null) ?? null,
  errorMessage: (r.error_message as string | null) ?? null,
  threadId: (r.thread_id as string | null) ?? null,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});

const COLS: Record<string, string> = {
  status: 'status',
  txHash: 'tx_hash',
  nonce: 'nonce',
  rawTx: 'raw_tx',
  blockNumber: 'block_number',
  blockHash: 'block_hash',
  errorCode: 'error_code',
  errorMessage: 'error_message',
  threadId: 'thread_id',
};

export class SqliteOperationRepository implements OperationRepository {
  constructor(private db: DB) {}

  get(opKey: string) {
    const r = this.db.prepare('SELECT * FROM operations WHERE op_key = ?').get(opKey) as Row | undefined;
    return r ? toOp(r) : null;
  }

  insertPlanned(op: Parameters<OperationRepository['insertPlanned']>[0]) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO operations (op_key, kind, invoice_id, request_id, from_addr, status, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?)`,
      )
      .run(op.opKey, op.kind, op.invoiceId.toString(), op.requestId, op.from, op.threadId, now, now);
    return this.get(op.opKey)!;
  }

  update(opKey: string, patch: Partial<Operation>) {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = COLS[k];
      if (!col) continue;
      sets.push(`${col} = ?`);
      vals.push(typeof v === 'bigint' ? v.toString() : (v ?? null));
    }
    sets.push('updated_at = ?');
    vals.push(Date.now(), opKey);
    this.db.prepare(`UPDATE operations SET ${sets.join(', ')} WHERE op_key = ?`).run(...vals);
    return this.get(opKey)!;
  }

  listByInvoice(invoiceId: bigint) {
    return (
      this.db
        .prepare('SELECT * FROM operations WHERE invoice_id = ? ORDER BY created_at')
        .all(invoiceId.toString()) as Row[]
    ).map(toOp);
  }

  listOpen() {
    return (
      this.db
        .prepare(
          "SELECT * FROM operations WHERE status IN ('planned','submitted','unknown') ORDER BY created_at",
        )
        .all() as Row[]
    ).map(toOp);
  }

  listConfirmedSince(sinceMs: number) {
    return (
      this.db
        .prepare(
          "SELECT * FROM operations WHERE status = 'confirmed' AND updated_at >= ? ORDER BY created_at",
        )
        .all(sinceMs) as Row[]
    ).map(toOp);
  }

  /** Confirmed operations whose block is above `afterBlock` (not yet final, so still exposed to reorgs). */
  listConfirmedAfter(afterBlock: bigint) {
    return (
      this.db
        .prepare(
          "SELECT * FROM operations WHERE status = 'confirmed' AND block_number IS NOT NULL AND CAST(block_number AS INTEGER) > ? ORDER BY created_at",
        )
        .all(Number(afterBlock < 0n ? 0n : afterBlock)) as Row[]
    ).map(toOp);
  }

  maxPendingNonce(from: Address) {
    const r = this.db
      .prepare(
        "SELECT MAX(nonce) AS n FROM operations WHERE lower(from_addr) = lower(?) AND nonce IS NOT NULL AND status IN ('submitted','unknown','confirmed')",
      )
      .get(from) as { n: number | null };
    return r.n;
  }
}

export class SqliteEvidenceRepository implements EvidenceRepository {
  constructor(private db: DB) {}

  saveQuote(q: StoredQuote) {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO quotes (request_id, invoice_id, payload_json, signature, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        q.requestId,
        q.invoiceId.toString(),
        JSON.stringify(quoteToWire(q.quote)),
        q.signature,
        q.createdAt,
      );
  }

  private rowToQuote(r: Row): StoredQuote {
    return {
      requestId: r.request_id as Hex,
      invoiceId: BigInt(r.invoice_id as string),
      quote: quoteFromWire(JSON.parse(r.payload_json as string)),
      signature: r.signature as Hex,
      createdAt: r.created_at as number,
    };
  }

  latestQuote(invoiceId: bigint) {
    const r = this.db
      .prepare('SELECT * FROM quotes WHERE invoice_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(invoiceId.toString()) as Row | undefined;
    return r ? this.rowToQuote(r) : null;
  }

  getQuote(requestId: Hex) {
    const r = this.db.prepare('SELECT * FROM quotes WHERE request_id = ?').get(requestId) as Row | undefined;
    return r ? this.rowToQuote(r) : null;
  }

  saveReport(r: StoredReport) {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO reports (request_id, invoice_id, payload_json, fetched_at) VALUES (?, ?, ?, ?)',
      )
      .run(r.requestId, r.invoiceId.toString(), JSON.stringify(r.payload), r.fetchedAt);
  }

  private rowToReport(r: Row): StoredReport {
    const payload = SignedReportWire.parse(JSON.parse(r.payload_json as string));
    return {
      requestId: r.request_id as Hex,
      invoiceId: BigInt(r.invoice_id as string),
      report: reportFromWire(payload.report),
      signature: payload.signature as Hex,
      payload,
      fetchedAt: r.fetched_at as number,
    };
  }

  getReport(requestId: Hex) {
    const r = this.db.prepare('SELECT * FROM reports WHERE request_id = ?').get(requestId) as Row | undefined;
    return r ? this.rowToReport(r) : null;
  }

  reportsForInvoice(invoiceId: bigint) {
    return (
      this.db
        .prepare('SELECT * FROM reports WHERE invoice_id = ? ORDER BY fetched_at')
        .all(invoiceId.toString()) as Row[]
    ).map((r) => this.rowToReport(r));
  }
}

export class SqliteActivityLog implements ActivityLog {
  private bus = new EventEmitter();
  constructor(private db: DB) {
    this.bus.setMaxListeners(200);
  }

  append(e: Omit<ActivityEvent, 'createdAt' | 'id'>): ActivityEvent {
    const createdAt = Date.now();
    const info = this.db
      .prepare(
        'INSERT INTO activity (invoice_id, thread_id, kind, level, message, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        e.invoiceId.toString(),
        e.threadId,
        e.kind,
        e.level,
        e.message.slice(0, 500),
        e.data ? JSON.stringify(e.data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : null,
        createdAt,
      );
    const ev: ActivityEvent = { ...e, id: Number(info.lastInsertRowid), createdAt };
    this.bus.emit('event', ev);
    return ev;
  }

  list(invoiceId: bigint, afterId = 0): ActivityEvent[] {
    return (
      this.db
        .prepare('SELECT * FROM activity WHERE invoice_id = ? AND id > ? ORDER BY id LIMIT 500')
        .all(invoiceId.toString(), afterId) as Row[]
    ).map((r) => ({
      id: r.id as number,
      invoiceId: BigInt(r.invoice_id as string),
      threadId: (r.thread_id as string | null) ?? null,
      kind: r.kind as string,
      level: r.level as ActivityEvent['level'],
      message: r.message as string,
      data: r.data_json ? JSON.parse(r.data_json as string) : undefined,
      createdAt: r.created_at as number,
    }));
  }

  countKind(invoiceId: bigint, kind: string): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS c FROM activity WHERE invoice_id = ? AND kind = ?')
        .get(invoiceId.toString(), kind) as { c: number }
    ).c;
  }

  subscribe(fn: (e: ActivityEvent) => void) {
    this.bus.on('event', fn);
    return () => this.bus.off('event', fn);
  }
}

/** Database-backed lease: one active workflow per invoice, safe across restarts (expiry-based). */
export class SqliteLeases {
  constructor(private db: DB) {}

  acquire(key: string, owner: string, ttlMs: number): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(
        `INSERT INTO leases (lease_key, owner, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(lease_key) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE leases.expires_at < ? OR leases.owner = excluded.owner`,
      )
      .run(key, owner, now + ttlMs, now);
    return r.changes === 1;
  }

  release(key: string, owner: string) {
    this.db.prepare('DELETE FROM leases WHERE lease_key = ? AND owner = ?').run(key, owner);
  }
}
