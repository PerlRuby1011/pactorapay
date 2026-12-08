import { randomUUID } from 'node:crypto';
import type { DB } from '../adapters/db/sqlite.ts';
import type { SqliteLeases } from '../adapters/db/repositories.ts';
import type { ActivityLog, AgentModel } from '../domain/interfaces.ts';
import type { JournaledGateway } from '../adapters/chain/gateway.ts';
import type { OperationRepository } from '../domain/interfaces.ts';
import { Command, buildAgentGraph, type WorkflowState } from '../../agent/graph.ts';
import type { Logger } from '../logger.ts';

export type RunStatus = 'queued' | 'running' | 'awaiting_review' | 'done' | 'failed';

export interface RunnerDeps {
  db: DB;
  leases: SqliteLeases;
  activity: ActivityLog;
  ops: OperationRepository;
  gateway: JournaledGateway;
  graph: ReturnType<typeof buildAgentGraph>;
  model: AgentModel;
  scope: string; // chainId:escrow — namespaces thread IDs and leases
  log: Logger;
  /** Waiting room: max workflows executing at once (local LLMs are CPU-bound). Extra runs queue FIFO. */
  maxConcurrent?: number;
  /** Invoice lease TTL and renewal period. The lease is renewed while a run is active. */
  leaseTtlMs?: number;
  leaseRenewMs?: number;
}

interface QueuedRun {
  invoiceId: bigint;
  threadId: string;
  input: unknown;
}

/**
 * Starts, resumes and recovers agent workflows. One active workflow per invoice (DB lease).
 * Correlation: threadId ↔ invoiceId ↔ op requestIds ↔ tx hashes are all persisted.
 */
export class AgentRunner {
  private owner = `worker-${randomUUID()}`;
  private active = 0;
  private waiting: QueuedRun[] = [];
  private maxConcurrent: number;
  /** Invoice leases this worker currently holds (renewed on a timer while running). */
  private held = new Set<string>();
  constructor(private d: RunnerDeps) {
    this.maxConcurrent = Math.max(1, d.maxConcurrent ?? Number(process.env.AGENT_MAX_CONCURRENT ?? 2));
  }

  /** True while this worker holds the invoice lease. The workflow checks this before every action. */
  holdsLease(invoiceId: bigint) {
    return this.held.has(this.leaseKey(invoiceId));
  }

  /** Number of runs waiting for a slot. */
  queueDepth() {
    return this.waiting.length;
  }

  /** 1-based position in the waiting room, 0 when running or not queued. */
  queuePosition(threadId: string) {
    const i = this.waiting.findIndex((q) => q.threadId === threadId);
    return i < 0 ? 0 : i + 1;
  }

  /** Admits a run now if a slot is free, otherwise queues it (FIFO). Status stays 'queued' in the DB meanwhile. */
  private enqueue(run: QueuedRun): number {
    if (this.active < this.maxConcurrent) {
      this.launch(run);
      return 0;
    }
    this.waiting.push(run);
    const position = this.waiting.length;
    this.d.activity.append({
      invoiceId: run.invoiceId,
      threadId: run.threadId,
      kind: 'workflow.waiting_room',
      level: 'pending',
      message: `Agent capacity is in use; this run is in the waiting room (position ${position}).`,
    });
    return position;
  }

  private launch(run: QueuedRun) {
    this.active++;
    void this.drive(run.invoiceId, run.threadId, run.input).finally(() => {
      this.active--;
      const next = this.waiting.shift();
      if (next) this.launch(next);
    });
  }

  private leaseKey(invoiceId: bigint) {
    return `invoice:${this.d.scope}:${invoiceId}`;
  }

  currentRun(invoiceId: bigint): { thread_id: string; status: RunStatus; model: string } | undefined {
    return this.d.db
      .prepare(
        'SELECT thread_id, status, model FROM agent_runs WHERE invoice_id = ? ORDER BY started_at DESC LIMIT 1',
      )
      .get(invoiceId.toString()) as { thread_id: string; status: RunStatus; model: string } | undefined;
  }

  runStats(invoiceId: bigint) {
    return this.d.db
      .prepare('SELECT * FROM agent_runs WHERE invoice_id = ? ORDER BY started_at DESC')
      .all(invoiceId.toString());
  }

  /** Starts a new run (or continues the existing active one). Returns immediately with the thread ID. */
  start(invoiceId: bigint): { threadId: string; started: boolean; reason?: string; queuePosition?: number } {
    const active = this.currentRun(invoiceId);
    if (active && (active.status === 'running' || active.status === 'queued'))
      return { threadId: active.thread_id, started: false, reason: 'already running' };
    if (active?.status === 'awaiting_review')
      return { threadId: active.thread_id, started: false, reason: 'awaiting review — use resume' };
    const threadId = `pp:${this.d.scope}:${invoiceId}:${Date.now()}`;
    this.d.db
      .prepare(
        "INSERT INTO agent_runs (thread_id, invoice_id, status, model, started_at) VALUES (?, ?, 'queued', ?, ?)",
      )
      .run(threadId, invoiceId.toString(), this.d.model.id, Date.now());
    const queuePosition = this.enqueue({
      invoiceId,
      threadId,
      input: { invoiceId: invoiceId.toString(), threadId, startedAt: Date.now() },
    });
    return { threadId, started: true, queuePosition };
  }

  /** Resumes a run paused for review. The decision itself is on-chain; the graph rereads state. */
  resume(invoiceId: bigint, by: string): { threadId: string | null; resumed: boolean } {
    const run = this.currentRun(invoiceId);
    if (!run || run.status !== 'awaiting_review') return { threadId: run?.thread_id ?? null, resumed: false };
    this.enqueue({ invoiceId, threadId: run.thread_id, input: new Command({ resume: { by } }) });
    return { threadId: run.thread_id, resumed: true };
  }

  /** Runs the graph until it ends or pauses. Never throws (errors become run status + activity). */
  async drive(invoiceId: bigint, threadId: string, input: unknown): Promise<RunStatus> {
    const key = this.leaseKey(invoiceId);
    const ttl = this.d.leaseTtlMs ?? 120_000;
    if (!this.d.leases.acquire(key, this.owner, ttl)) {
      this.d.activity.append({
        invoiceId,
        threadId,
        kind: 'workflow.locked',
        level: 'warning',
        message: 'Another worker holds this invoice; not starting a second workflow.',
      });
      return 'queued';
    }
    this.held.add(key);
    // Renew while running; if renewal fails another worker owns the invoice now, so stop acting.
    const renew = setInterval(
      () => {
        if (!this.held.has(key)) return;
        if (!this.d.leases.acquire(key, this.owner, ttl)) {
          this.held.delete(key);
          this.d.log.warn({ invoiceId: invoiceId.toString(), threadId }, 'invoice lease lost');
        }
      },
      this.d.leaseRenewMs ?? Math.max(1_000, Math.floor(ttl / 4)),
    );
    this.setStatus(threadId, 'running');
    let status: RunStatus = 'failed';
    try {
      await this.d.graph.invoke(input as never, {
        configurable: { thread_id: threadId },
        recursionLimit: 80,
      });
      const snap = await this.d.graph.getState({ configurable: { thread_id: threadId } });
      const v = snap.values as WorkflowState;
      const interrupted = (snap.tasks ?? []).some((t) => (t.interrupts ?? []).length > 0);
      status = interrupted
        ? 'awaiting_review'
        : v.status === 'done'
          ? 'done'
          : v.status === 'pending_chain'
            ? 'queued'
            : v.status === 'failed'
              ? 'failed'
              : 'done';
      this.d.db
        .prepare(
          'UPDATE agent_runs SET steps = ?, llm_calls = ?, input_tokens = ?, output_tokens = ? WHERE thread_id = ?',
        )
        .run(v.steps ?? 0, v.llmCalls ?? 0, v.inputTokens ?? 0, v.outputTokens ?? 0, threadId);
      if (v.status === 'pending_chain') {
        this.d.activity.append({
          invoiceId,
          threadId,
          kind: 'workflow.pending_chain',
          level: 'pending',
          message: 'Waiting for an in-flight transaction to settle; will resume automatically.',
        });
      } else if (status === 'done') {
        this.d.activity.append({
          invoiceId,
          threadId,
          kind: 'workflow.done',
          level: 'info',
          message: `Agent finished: ${v.outcome || 'done'}`,
        });
      }
    } catch (e) {
      const msg = (e as Error).message?.slice(0, 300) ?? String(e);
      this.d.log.error({ invoiceId: invoiceId.toString(), threadId, err: msg }, 'workflow error');
      this.d.activity.append({
        invoiceId,
        threadId,
        kind: 'workflow.error',
        level: 'error',
        message: `Agent stopped on an error (state unknown → no further actions): ${msg}`,
      });
      this.d.db.prepare('UPDATE agent_runs SET error = ? WHERE thread_id = ?').run(msg, threadId);
      status = 'failed';
    } finally {
      clearInterval(renew);
      const stillOwner = this.held.delete(key);
      this.setStatus(threadId, status);
      if (stillOwner) this.d.leases.release(key, this.owner); // never release a lease another worker took over
    }
    return status;
  }

  private setStatus(threadId: string, status: RunStatus) {
    const ended = status === 'done' || status === 'failed' ? Date.now() : null;
    this.d.db
      .prepare('UPDATE agent_runs SET status = ?, ended_at = COALESCE(?, ended_at) WHERE thread_id = ?')
      .run(status, ended, threadId);
  }

  /**
   * Restart recovery: (1) reconcile every open journal entry against the chain (rebroadcast/confirm/fail),
   * (2) resume runs that were mid-flight from their durable checkpoint. A missing checkpoint never causes a new
   * purchase: the situation is re-derived from chain logs and the journal.
   */
  /** Reorg safety net: recheck provisional confirmations; record any change in the activity log. */
  async reconcileProvisional(): Promise<number> {
    const r = await this.d.gateway.reconcileProvisional();
    for (const op of r.changed)
      this.d.activity.append({
        invoiceId: op.invoiceId,
        threadId: op.threadId,
        kind: 'recovery.reorg',
        level: 'warning',
        message: `Chain reorganisation affected ${op.kind} (${op.opKey.slice(0, 22)}…); re-established: ${op.status}${op.blockNumber ? ` in block ${op.blockNumber}` : ''}.`,
        data: { txHash: op.txHash },
      });
    return r.checked;
  }

  async recover(): Promise<{ reconciled: number; provisional: number; resumed: number }> {
    const open = this.d.ops.listOpen();
    for (const op of open) {
      try {
        const r = await this.d.gateway.settle(op.opKey);
        this.d.activity.append({
          invoiceId: op.invoiceId,
          threadId: op.threadId,
          kind: 'recovery.reconciled',
          level: 'info',
          message: `Recovered ${op.kind} (${op.opKey.slice(0, 22)}…): ${r.status}`,
          data: { txHash: op.txHash },
        });
      } catch (e) {
        this.d.log.warn({ opKey: op.opKey, err: (e as Error).message }, 'reconcile failed; will retry later');
      }
    }
    let provisional = 0;
    try {
      provisional = await this.reconcileProvisional();
    } catch (e) {
      this.d.log.warn({ err: (e as Error).message }, 'provisional reconciliation failed; will retry');
    }
    const runs = this.d.db
      .prepare("SELECT thread_id, invoice_id FROM agent_runs WHERE status IN ('queued','running')")
      .all() as { thread_id: string; invoice_id: string }[];
    for (const r of runs) {
      const invoiceId = BigInt(r.invoice_id);
      this.d.activity.append({
        invoiceId,
        threadId: r.thread_id,
        kind: 'recovery.resume',
        level: 'info',
        message: 'Resuming agent workflow from durable checkpoint after restart.',
      });
      const snap = await this.d.graph.getState({ configurable: { thread_id: r.thread_id } });
      const input =
        snap.next.length > 0 || snap.values?.invoiceId
          ? null
          : { invoiceId: r.invoice_id, threadId: r.thread_id, startedAt: Date.now() };
      this.enqueue({ invoiceId, threadId: r.thread_id, input });
    }
    return { reconciled: open.length, provisional, resumed: runs.length };
  }
}
