import { join } from 'node:path';
import { createPublicClient, http, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { proofPayReader } from '@proofpay/core';
import { DATA_DIR, loadConfig, type Config } from '../config.ts';
import { openDb } from '../adapters/db/sqlite.ts';
import {
  SqliteActivityLog,
  SqliteEvidenceRepository,
  SqliteLeases,
  SqliteOperationRepository,
} from '../adapters/db/repositories.ts';
import { JournaledGateway, NonceAllocator, type GatewayDeps } from '../adapters/chain/gateway.ts';
import { chainFor } from '../adapters/chain/chains.ts';
import { HttpEvidenceProvider } from '../adapters/provider/httpProvider.ts';
import { RuleBasedModel } from '../adapters/model/ruleBased.ts';
import { ClaudeModel } from '../adapters/model/claude.ts';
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
    receiptTimeoutMs?: number;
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

  const model: AgentModel =
    opts.model ??
    (cfg.agentMode === 'claude'
      ? new ClaudeModel({ model: cfg.anthropicModel, effort: cfg.agentEffort })
      : new RuleBasedModel());

  const checkpointer = SqliteSaver.fromConnString(join(dataDir, 'checkpoints.db'));
  const graph = buildAgentGraph({ toolbox, model, activity, checkpointer });
  const runner = new AgentRunner({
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
    graph,
    runner,
    agent,
    log,
    close: () => db.close(),
  };
}
export type Container = ReturnType<typeof buildContainer>;
