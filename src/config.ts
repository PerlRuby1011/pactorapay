import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { getAddress, type Address, type Hex } from 'viem';
import { pqKeygen } from '@proofpay/core';

/**
 * Runtime configuration. Two modes:
 *  - local: Anvil + MOCK token; addresses and *generated local-only* keys come from data/runtime/local.json
 *  - aevum: Aevum testnet; addresses and keys come only from environment variables (never from files in git)
 */
export const ROOT = resolve(import.meta.dirname, '..');
export const DATA_DIR = resolve(process.env.PROOFPAY_DATA_DIR ?? join(ROOT, 'data', 'runtime'));
export const LOCAL_FILE = join(DATA_DIR, 'local.json');

const hexKey = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

export const LocalFile = z.object({
  warning: z.string(),
  chainId: z.number(),
  rpcUrl: z.string(),
  token: addr,
  escrow: addr,
  deployBlock: z.number(),
  accounts: z.record(z.string(), z.object({ address: addr, privateKey: hexKey })),
});
export type LocalFileT = z.infer<typeof LocalFile>;

export interface Config {
  mode: 'local' | 'aevum';
  chainId: number;
  rpcUrl: string;
  explorerUrl: string | null;
  token: Address;
  tokenIsMock: boolean;
  escrow: Address;
  deployBlock: bigint;
  confirmations: number;
  providerUrl: string;
  providerPublicOrigin: string;
  appPort: number;
  providerPort: number;
  allowedOrigins: string[];
  /** auto = free local LLM if reachable, else labelled rule-based fallback (free-first default). */
  agentMode: AgentMode;
  /** Provider-neutral OpenAI-compatible endpoint (Ollama, llama.cpp, LM Studio, vLLM, …). */
  llmBaseUrl: string;
  llmModel: string;
  llmTimeoutMs: number;
  /** Output-token limit per model call (default 512; capped at 8,000). */
  llmMaxTokens: number;
  /** Optional OpenAI-style `reasoning_effort` for reasoning models (e.g. `none`, `low`); unset = not sent. */
  llmReasoningEffort?: string;
  anthropicModel: string;
  agentEffort: 'low' | 'medium' | 'high';
  /** Role addresses known to this deployment (public). */
  roles: Partial<
    Record<
      'deployer' | 'buyer' | 'supplier' | 'reviewer' | 'provider' | 'providerSigner' | 'agent' | 'attacker',
      Address
    >
  >;
  /** Server-side secrets. Never sent to the UI or logged. */
  secrets: {
    agentKey?: Hex;
    providerSignerKey?: Hex;
    attackerKey?: Hex;
    llmApiKey?: string;
    /** 32-byte seed of the provider's ML-DSA-65 key (provider process only). */
    providerPqSeed?: Hex;
  };
  /**
   * Post-quantum report attestation. `pinnedPublicKeyId` = keccak256 of the provider's ML-DSA-65 public key,
   * distributed out of band. Policy `required` rejects reports without a valid attestation.
   */
  pq: { pinnedPublicKeyId?: Hex; policy: 'required' | 'optional' | 'off' };
  /** Local-only: demo keys for scripted demos (buyer, reviewer). Undefined in aevum mode. */
  localKeys?: Record<string, Hex>;
}

export type AgentMode = 'auto' | 'local-llm' | 'rule' | 'claude';
export function parseAgentMode(v: string | undefined): AgentMode {
  const m = (v ?? 'auto') as AgentMode;
  if (!['auto', 'local-llm', 'rule', 'claude'].includes(m))
    throw new Error(`AGENT_MODE must be auto | local-llm | rule | claude`);
  return m;
}

export function readLocalFile(): LocalFileT | null {
  if (!existsSync(LOCAL_FILE)) return null;
  return LocalFile.parse(JSON.parse(readFileSync(LOCAL_FILE, 'utf8')));
}

const env = (k: string) =>
  process.env[k] && process.env[k]!.trim() !== '' ? process.env[k]!.trim() : undefined;

export function loadConfig(): Config {
  const mode = (env('PROOFPAY_MODE') ?? 'local') as 'local' | 'aevum';
  const common = {
    confirmations: Number(env('CONFIRMATIONS') ?? (mode === 'local' ? 1 : 2)),
    providerUrl: env('PROVIDER_URL') ?? 'http://127.0.0.1:8788',
    providerPublicOrigin: env('PROVIDER_PUBLIC_ORIGIN') ?? 'http://127.0.0.1:8788',
    appPort: Number(env('APP_PORT') ?? 8787),
    providerPort: Number(env('PROVIDER_PORT') ?? 8788),
    allowedOrigins: (env('ALLOWED_ORIGINS') ?? 'http://127.0.0.1:5173,http://localhost:5173').split(','),
    agentMode: parseAgentMode(env('AGENT_MODE')),
    llmBaseUrl: env('LLM_BASE_URL') ?? 'http://127.0.0.1:11434/v1',
    llmModel: env('LLM_MODEL') ?? 'llama3.2:3b',
    llmTimeoutMs: Number(env('LLM_TIMEOUT_MS') ?? 180_000),
    llmMaxTokens: Math.min(Math.max(Number(env('LLM_MAX_TOKENS') ?? 512) || 512, 64), 8_000),
    llmReasoningEffort: env('LLM_REASONING_EFFORT') || undefined,
    anthropicModel: env('ANTHROPIC_MODEL') ?? 'claude-opus-5-5',
    agentEffort: (env('AGENT_EFFORT') ?? 'low') as 'low' | 'medium' | 'high',
  };

  if (mode === 'local') {
    const lf = readLocalFile();
    if (!lf) throw new Error(`Local mode: ${LOCAL_FILE} not found. Run \`npm run local:up\` first.`);
    const a = (r: string) => (lf.accounts[r] ? getAddress(lf.accounts[r]!.address) : undefined);
    const k = (r: string) => lf.accounts[r]?.privateKey as Hex | undefined;
    return {
      mode,
      chainId: lf.chainId,
      rpcUrl: env('RPC_URL') ?? lf.rpcUrl,
      explorerUrl: null,
      token: getAddress(lf.token),
      tokenIsMock: true,
      escrow: getAddress(lf.escrow),
      deployBlock: BigInt(lf.deployBlock),
      ...common,
      roles: {
        deployer: a('deployer'),
        buyer: a('buyer'),
        supplier: a('supplier'),
        reviewer: a('reviewer'),
        provider: a('provider'),
        providerSigner: a('providerSigner'),
        agent: a('agent'),
        attacker: a('attacker'),
      },
      secrets: {
        agentKey: k('agent'),
        providerSignerKey: k('providerSigner'),
        attackerKey: k('attacker'),
        llmApiKey: env('LLM_API_KEY'),
        providerPqSeed: k('providerPq'),
      },
      pq: pqConfig(
        env('PROVIDER_PQ_PUBLIC_KEY_ID') ??
          (k('providerPq') ? pqKeygen(k('providerPq')!).publicKeyId : undefined),
      ),
      localKeys: Object.fromEntries(Object.entries(lf.accounts).map(([r, v]) => [r, v.privateKey as Hex])),
    };
  }

  const req = (k: string) => {
    const v = env(k);
    if (!v) throw new Error(`aevum mode: missing required env ${k} (see .env.example)`);
    return v;
  };
  const optKey = (k: string) => {
    const v = env(k);
    if (v && !hexKey.safeParse(v).success) throw new Error(`${k} is not a 32-byte hex key`);
    return v as Hex | undefined;
  };
  const optAddr = (k: string) => (env(k) ? getAddress(env(k)!) : undefined);
  return {
    mode,
    chainId: Number(env('CHAIN_ID') ?? 44005),
    rpcUrl: env('RPC_URL') ?? 'https://rpc-test.qday.info',
    explorerUrl: env('EXPLORER_URL') ?? 'https://explorer-test.qday.info',
    token: getAddress(env('TOKEN_ADDRESS') ?? '0x456569838f1d43009A91ebA4263147Afd7233483'),
    tokenIsMock: false,
    escrow: getAddress(req('ESCROW_ADDRESS')),
    deployBlock: BigInt(env('DEPLOY_BLOCK') ?? 0),
    ...common,
    roles: {
      buyer: optAddr('BUYER_ADDRESS'),
      supplier: optAddr('SUPPLIER_ADDRESS'),
      reviewer: optAddr('REVIEWER_ADDRESS'),
      provider: optAddr('PROVIDER_PAYMENT_ADDRESS'),
      providerSigner: optAddr('PROVIDER_SIGNER_ADDRESS'),
      agent: optAddr('AGENT_ADDRESS'),
    },
    secrets: {
      agentKey: optKey('AGENT_PRIVATE_KEY'),
      providerSignerKey: optKey('PROVIDER_SIGNER_PRIVATE_KEY'),
      llmApiKey: env('LLM_API_KEY'),
      providerPqSeed: optKey('PROVIDER_PQ_SEED'),
    },
    pq: pqConfig(env('PROVIDER_PQ_PUBLIC_KEY_ID') as Hex | undefined),
  };
}

function pqConfig(pin: string | undefined): Config['pq'] {
  if (pin && !/^0x[0-9a-fA-F]{64}$/.test(pin))
    throw new Error('PROVIDER_PQ_PUBLIC_KEY_ID must be a 32-byte hex id');
  const policy = (env('PQ_ATTESTATION') ?? (pin ? 'required' : 'off')) as Config['pq']['policy'];
  if (!['required', 'optional', 'off'].includes(policy))
    throw new Error('PQ_ATTESTATION must be required | optional | off');
  if (policy !== 'off' && !pin)
    throw new Error('PQ_ATTESTATION needs PROVIDER_PQ_PUBLIC_KEY_ID (pinned key id)');
  return { pinnedPublicKeyId: pin as Hex | undefined, policy };
}

export const explorerTx = (c: Config, hash: string) => (c.explorerUrl ? `${c.explorerUrl}/tx/${hash}` : null);
export const explorerAddr = (c: Config, a: string) =>
  c.explorerUrl ? `${c.explorerUrl}/address/${a}` : null;
