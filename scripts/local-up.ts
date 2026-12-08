/**
 * Local stack launcher (no paid keys, no Aevum credentials):
 *   npm run local:up            resume: reuse persisted chain state, journal and checkpoints
 *   npm run local:up -- --reset wipe local runtime data (keeps data/runtime/aevum-*) and start fresh
 *   flags: --no-ui  --chain-only
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { localAccounts, ensureDeployed, resetRuntime, rpcAlive, startAnvil, waitFor } from './local-chain.ts';
import { ROOT } from '../src/config.ts';

const args = new Set(process.argv.slice(2));
const RPC = process.env.RPC_URL ?? 'http://127.0.0.1:8545';
const children: ChildProcess[] = [];

if (args.has('--reset')) {
  resetRuntime();
  console.log('[local] runtime data wiped (--reset)');
}
const { mnemonic, accounts } = localAccounts();

if ((await rpcAlive(RPC)) === null) {
  console.log('[local] starting anvil (chain 31337, shanghai, persisted state)');
  children.push(startAnvil(mnemonic));
  await waitFor(async () => (await rpcAlive(RPC)) === 31337);
} else if ((await rpcAlive(RPC)) !== 31337) {
  throw new Error(`${RPC} is not a local 31337 chain; refusing to deploy`);
}
const lf = await ensureDeployed(RPC, accounts);
console.log(`[local] escrow ${lf.escrow}  MOCK token ${lf.token}  (LOCAL ONLY)`);
for (const [r, a] of Object.entries(lf.accounts)) console.log(`[local]   ${r.padEnd(15)} ${a.address}`);

const run = (name: string, cmd: string, a: string[]) => {
  const p = spawn(cmd, a, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PROOFPAY_MODE: 'local' },
  });
  const pre = (b: Buffer) =>
    b
      .toString()
      .split('\n')
      .filter(Boolean)
      .forEach((l) => console.log(`[${name}] ${l}`));
  p.stdout!.on('data', pre);
  p.stderr!.on('data', pre);
  p.on('exit', (code) => console.log(`[${name}] exited ${code}`));
  children.push(p);
};

if (!args.has('--chain-only')) {
  run('provider', 'npx', ['tsx', 'services/provider/main.ts']);
  run('app', 'npx', ['tsx', 'services/app/main.ts']);
  if (!args.has('--no-ui')) run('ui', 'npm', ['run', '-w', 'app', 'dev']);
  console.log(
    '[local] UI → http://127.0.0.1:5173   API → http://127.0.0.1:8787   provider → http://127.0.0.1:8788',
  );
}

const stop = () => {
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
if (args.has('--chain-only') && children.length === 0) process.exit(0);
