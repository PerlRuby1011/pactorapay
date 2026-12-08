import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, http, type Hex, type PublicClient } from 'viem';
import { english, generateMnemonic, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { mockUsd8Abi, proofPayEscrowAbi } from '@proofpay/core';
import { mockUsd8Bytecode, proofPayEscrowBytecode } from '../packages/proofpay-core/src/bytecode.ts';
import { DATA_DIR, LOCAL_FILE, readLocalFile, type LocalFileT } from '../src/config.ts';

export const ROLES = [
  'deployer',
  'buyer',
  'supplier',
  'reviewer',
  'provider',
  'providerSigner',
  'agent',
  'attacker',
  'providerPq', // index 8: its private key bytes are used only as the ML-DSA-65 seed (LOCAL ONLY)
] as const;

const MNEMONIC_FILE = join(DATA_DIR, 'local-mnemonic.txt');

/** Generates (once) a random local-only mnemonic. Never use these keys on any real network. */
export function localAccounts() {
  mkdirSync(DATA_DIR, { recursive: true });
  let mnemonic: string;
  if (existsSync(MNEMONIC_FILE)) mnemonic = readFileSync(MNEMONIC_FILE, 'utf8').trim();
  else {
    mnemonic = generateMnemonic(english);
    writeFileSync(MNEMONIC_FILE, mnemonic + '\n', { mode: 0o600 });
  }
  const accounts = Object.fromEntries(
    ROLES.map((r, i) => {
      const a = mnemonicToAccount(mnemonic, { addressIndex: i });
      const pk = `0x${Buffer.from(a.getHdKey().privateKey!).toString('hex')}` as Hex;
      return [r, { address: a.address, privateKey: pk }];
    }),
  ) as Record<(typeof ROLES)[number], { address: `0x${string}`; privateKey: Hex }>;
  return { mnemonic, accounts };
}

export async function rpcAlive(url: string): Promise<number | null> {
  try {
    const c = createPublicClient({ transport: http(url, { timeout: 1500, retryCount: 0 }) });
    return await c.getChainId();
  } catch {
    return null;
  }
}

export function startAnvil(
  mnemonic: string,
  port = 8545,
  opts: { stateFile?: string | null } = {},
): ChildProcess {
  const anvil = process.env.ANVIL_BIN ?? join(process.env.HOME ?? '', '.foundry', 'bin', 'anvil');
  const bin = existsSync(anvil) ? anvil : 'anvil';
  const stateFile = opts.stateFile === undefined ? join(DATA_DIR, 'anvil-state.json') : opts.stateFile;
  const args = [
    '--port',
    String(port),
    '--host',
    process.env.ANVIL_HOST ?? '127.0.0.1',
    '--chain-id',
    '31337',
    '--mnemonic',
    mnemonic,
    '--accounts',
    '10',
    '--hardfork',
    'shanghai',
    '--silent',
  ];
  if (stateFile) args.push('--state', stateFile, '--state-interval', '5');
  return spawn(bin, args, { stdio: ['ignore', 'inherit', 'inherit'] });
}

export async function waitFor(fn: () => Promise<boolean>, ms = 15_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('timed out waiting');
}

/** Deploys MOCK token + escrow if local.json is missing or its contracts are gone. Mints mock tokens to buyer. */
export async function ensureDeployed(
  rpcUrl: string,
  accounts: ReturnType<typeof localAccounts>['accounts'],
): Promise<LocalFileT> {
  const pub = createPublicClient({ chain: foundry, transport: http(rpcUrl) }) as PublicClient;
  const existing = readLocalFile();
  if (existing) {
    const code = await pub.getCode({ address: existing.escrow as `0x${string}` }).catch(() => undefined);
    if (code && code !== '0x') return existing;
  }
  const lf = await deployLocal(rpcUrl, accounts);
  writeFileSync(LOCAL_FILE, JSON.stringify(lf, null, 2), { mode: 0o600 });
  return lf;
}

/** Deploys MOCK token + escrow and mints to buyer. Returns the local deployment record (does not write files). */
export async function deployLocal(
  rpcUrl: string,
  accounts: Record<string, { address: `0x${string}`; privateKey: Hex }>,
): Promise<LocalFileT> {
  const pub = createPublicClient({ chain: foundry, transport: http(rpcUrl) }) as PublicClient;
  const deployer = privateKeyToAccount(accounts.deployer!.privateKey);
  const w = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });
  const tokenHash = await w.deployContract({ abi: mockUsd8Abi, bytecode: mockUsd8Bytecode });
  const token = (await pub.waitForTransactionReceipt({ hash: tokenHash })).contractAddress!;
  const escrowHash = await w.deployContract({
    abi: proofPayEscrowAbi,
    bytecode: proofPayEscrowBytecode,
    args: [token, deployer.address],
  });
  const er = await pub.waitForTransactionReceipt({ hash: escrowHash });
  const mint = await w.writeContract({
    address: token,
    abi: mockUsd8Abi,
    functionName: 'mint',
    args: [accounts.buyer!.address, 1_000_000_000n],
  });
  await pub.waitForTransactionReceipt({ hash: mint });
  return {
    warning: 'LOCAL DEVELOPMENT ONLY. Generated keys for Anvil. Never fund or reuse on any real network.',
    chainId: 31337,
    rpcUrl,
    token,
    escrow: er.contractAddress!,
    deployBlock: Number(er.blockNumber),
    accounts,
  };
}

/** Wipes LOCAL runtime data only. Testnet journals (`aevum-*` subdirectories) are never touched. */
export function resetRuntime() {
  if (!existsSync(DATA_DIR)) return;
  for (const name of readdirSync(DATA_DIR)) {
    if (name.startsWith('aevum-')) continue;
    rmSync(join(DATA_DIR, name), { recursive: true, force: true });
  }
}
