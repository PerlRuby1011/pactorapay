import { join } from 'node:path';
import { createPublicClient, http, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { proofPayReader } from '@proofpay/core';
import { DATA_DIR, loadConfig, type Config } from '../config.ts';
import { bindScope, openDb } from '../adapters/db/sqlite.ts';
import {
  SqliteActivityLog,
  SqliteEvidenceRepository,
  SqliteLeases,
  SqliteOperationRepository,
} from '../adapters/db/repositories.ts';
import { JournaledGateway, NonceAllocator, type GatewayDeps } from '../adapters/chain/gateway.ts';
import { chainFor } from '../adapters/chain/chains.ts';
import { HttpEvidenceProvider } from '../adapters/provider/httpProvider.ts';
import { modelForMode } from './modelSelection.ts';
import { AgentToolbox } from './agentTools.ts';
import { AgentRunner } from './agentRunner.ts';
import { buildAgentGraph } from '../../agent/graph.ts';
import { logger } from '../logger.ts';
import type { AgentModel } from '../domain/interfaces.ts';

/** Composition root: the only place concrete adapters are wired to application services. */
export function buildContainer(
  opts: {
    cfg?: Config;
    dataDir?: string;
    faults?: GatewayDeps['faults'];
    model?: AgentModel;
    modelReason?: string;
    receiptTimeoutMs?: number;
    /** Waiting room capacity for concurrent agent runs (default AGENT_MAX_CONCURRENT or 2). */
    maxConcurrentRuns?: number;
    leaseTtlMs?: number;
    leaseRenewMs?: number;
  } = {},
) {
  const cfg = opts.cfg ?? loadConfig();
  const dataDir = opts.dataDir ?? DATA_DIR;
  const chain = chainFor(cfg);
  const client = createPublicClient({
    chain,
    transport: http(cfg.rpcUrl, { timeout: 15_000, retryCount: 1 }),
    pollingInterval: cfg.mode === 'local' ? 250 : 2_000,
  }) as PublicClient;
  const db = openDb(join(dataDir, 'app.db'));
  bindScope(db, `${cfg.chainId}:${cfg.escrow}`);
  const ops = new SqliteOperationRepository(db);
  const evidence = new SqliteEvidenceRepository(db);
  const activity = new SqliteActivityLog(db);
  const leases = new SqliteLeases(db);
  const reader = proofPayReader(client, cfg.escrow);

  if (!cfg.secrets.agentKey) throw new Error('agent key missing (AGENT_PRIVATE_KEY or local.json)');
  const agent = privateKeyToAccount(cfg.secrets.agentKey);
  const log = logger.child({ svc: 'app' });

  const gateway = new JournaledGateway({
    client,
    chain,
    escrow: cfg.escrow,
    account: agent,
    ops,
    nonces: new NonceAllocator(client, ops),
    confirmations: cfg.confirmations,
    receiptTimeoutMs: opts.receiptTimeoutMs ?? (cfg.mode === 'local' ? 20_000 : 120_000),
    log,
    faults: opts.faults,
    domainEffectVisible: async (op) => {
      if (op.kind === 'purchase' && op.requestId)
        return (await reader.purchase(op.requestId)).invoiceId === op.invoiceId;
      if (op.kind === 'submit' && op.requestId) return (await reader.purchase(op.requestId)).reportSubmitted;
      return false;
    },
  });

  const provider = new HttpEvidenceProvider({
    pq: cfg.pq,
    baseUrl: cfg.providerUrl,
    audience: cfg.providerPublicOrigin,
    chainId: cfg.chainId,
    escrow: cfg.escrow,
    // Signer authority comes from chain state per invoice; the toolbox re-checks quote binding too.
    expectedSigner: async () =>
      cfg.roles.providerSigner ??
      (() => {
        throw new Error('provider signer unknown');
      })(),
  });

  const toolbox = new AgentToolbox({
    client,
    escrow: cfg.escrow,
    deployBlock: cfg.deployBlock,
    reader,
    provider,
    gateway,
    ops,
    evidence,
    activity,
    agent,
  });

  const choice = opts.model
    ? { model: opts.model, reason: opts.modelReason ?? 'provided by caller' }
    : modelForMode(cfg);
  const model: AgentModel = choice.model;

  const checkpointer = SqliteSaver.fromConnString(join(dataDir, 'checkpoints.db'));
  // Late-bound: the graph asks the runner (created below) whether this worker still holds the invoice lease.
  const leaseGuard = { canAct: (_invoiceId: bigint) => true };
  const graph = buildAgentGraph({
    toolbox,
    model,
    activity,
    checkpointer,
    canAct: (id) => leaseGuard.canAct(id),
  });
  const runner = new AgentRunner({
    leaseTtlMs: opts.leaseTtlMs,
    leaseRenewMs: opts.leaseRenewMs,
    maxConcurrent: opts.maxConcurrentRuns,
    db,
    leases,
    activity,
    ops,
    gateway,
    graph,
    model,
    scope: `${cfg.chainId}:${cfg.escrow}`,
    log,
  });
  leaseGuard.canAct = (id) => runner.holdsLease(id);

  return {
    cfg,
    client,
    db,
    ops,
    evidence,
    activity,
    leases,
    reader,
    gateway,
    provider,
    toolbox,
    model,
    modelReason: choice.reason,
    graph,
    runner,
    agent,
    log,
    close: () => db.close(),
  };
}
export type Container = ReturnType<typeof buildContainer>;
