import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { getAddress, type Hex } from 'viem';
import { pqKeygen } from '@proofpay/core';
import { english, generateMnemonic, mnemonicToAccount } from 'viem/accounts';
import { ROLES, deployLocal, rpcAlive, startAnvil, waitFor } from '../scripts/local-chain.ts';
import type { Config } from '../src/config.ts';
import { buildContainer } from '../src/application/container.ts';
import { buildProviderServer } from '../services/provider/main.ts';

/** Isolated Anvil + deployment + DEMO provider for integration tests (LOCAL/TEST ONLY). */
export async function startStack(
  opts: {
    providerPort?: number;
    llmBaseUrl?: string;
    llmModel?: string;
    pqPolicy?: 'required' | 'optional' | 'off';
  } = {},
) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const providerPort = opts.providerPort ?? port + 1;
  const rpcUrl = `http://127.0.0.1:${port}`;
  const mnemonic = generateMnemonic(english);
  const accounts = Object.fromEntries(
    ROLES.map((r, i) => {
      const a = mnemonicToAccount(mnemonic, { addressIndex: i });
      return [
        r,
        {
          address: a.address,
          privateKey: `0x${Buffer.from(a.getHdKey().privateKey!).toString('hex')}` as Hex,
        },
      ];
    }),
  );
  const anvil: ChildProcess = startAnvil(mnemonic, port, { stateFile: null });
  await waitFor(async () => (await rpcAlive(rpcUrl)) === 31337);
  const lf = await deployLocal(rpcUrl, accounts);
  const dataDir = mkdtempSync(join(tmpdir(), 'pp-it-'));
  const a = (r: string) => getAddress(lf.accounts[r]!.address);
  const k = (r: string) => lf.accounts[r]!.privateKey as Hex;
  const cfg: Config = {
    mode: 'local',
    chainId: 31337,
    rpcUrl,
    explorerUrl: null,
    token: getAddress(lf.token),
    tokenIsMock: true,
    escrow: getAddress(lf.escrow),
    deployBlock: BigInt(lf.deployBlock),
    confirmations: 1,
    providerUrl: `http://127.0.0.1:${providerPort}`,
    providerPublicOrigin: `http://127.0.0.1:${providerPort}`,
    appPort: 0,
    providerPort,
    allowedOrigins: ['http://127.0.0.1:5173'],
    agentMode: 'rule',
    llmBaseUrl: opts.llmBaseUrl ?? 'http://127.0.0.1:9/v1',
    llmModel: opts.llmModel ?? 'mock-model',
    llmTimeoutMs: 10_000,
    llmMaxTokens: 512,
    anthropicModel: 'claude-opus-5-5',
    agentEffort: 'low',
    roles: Object.fromEntries(ROLES.map((r) => [r, a(r)])) as Config['roles'],
    secrets: {
      agentKey: k('agent'),
      providerSignerKey: k('providerSigner'),
      attackerKey: k('attacker'),
      providerPqSeed: k('providerPq'),
    },
    pq: { pinnedPublicKeyId: pqKeygen(k('providerPq')).publicKeyId, policy: opts.pqPolicy ?? 'required' },
    localKeys: Object.fromEntries(ROLES.map((r) => [r, k(r)])),
  };
  const { app: provider } = await buildProviderServer({ cfg, dataDir });
  await provider.listen({ host: '127.0.0.1', port: providerPort });
  const containers: ReturnType<typeof buildContainer>[] = [];
  const container = (o: Parameters<typeof buildContainer>[0] = {}) => {
    const c = buildContainer({ cfg, dataDir, ...o });
    containers.push(c);
    return c;
  };
  return {
    cfg,
    dataDir,
    rpcUrl,
    provider,
    container,
    async stop() {
      for (const c of containers) {
        try {
          c.close();
        } catch {
          /* already closed */
        }
      }
      await provider.close();
      anvil.kill('SIGKILL');
    },
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;

export async function rpc(url: string, method: string, params: unknown[] = []) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
