// Lightweight secret scan over git-tracked files (runs locally and in CI next to gitleaks).
import { execSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

const files = execSync('git ls-files', { encoding: 'utf8' }).split('\n').filter(Boolean);
const skip = [/^contracts\/lib\//, /package-lock\.json$/, /bytecode\.ts$/, /\.(png|jpg|ico|svg)$/];
const forbiddenPaths = [
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$)[^/]+$/,
  /local-mnemonic\.txt$/,
  /local\.json$/,
  /\.db(-wal|-shm)?$/,
];
const rules = [
  {
    name: 'EVM private key assignment',
    re: /(private[_-]?key|priv[_-]?key|secret)["'\s:=]+0x[0-9a-fA-F]{64}\b/i,
  },
  { name: 'Anthropic API key', re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'Post-quantum seed assignment', re: /PQ_SEED["'\s:=]+0x[0-9a-fA-F]{64}\b/i },
  { name: 'Generic bearer token', re: /Bearer\s+[A-Za-z0-9._-]{30,}/ },
  { name: 'BIP-39 mnemonic assignment', re: /mnemonic["'\s:=]+["'](\w+\s){11,23}\w+["']/i },
];
const findings = [];
for (const f of files) {
  if (forbiddenPaths.some((r) => r.test(f))) findings.push(`${f}: file must never be committed`);
  if (skip.some((r) => r.test(f))) continue;
  if (statSync(f).size > 2_000_000) continue;
  const text = readFileSync(f, 'utf8');
  text.split('\n').forEach((line, i) => {
    for (const r of rules) if (r.re.test(line)) findings.push(`${f}:${i + 1}: ${r.name}`);
  });
}
if (process.argv.includes('--history')) {
  // Every line ever added in any commit on any branch.
  const log = execSync('git log --all -p --no-color --unified=0', {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
  let file = '';
  for (const line of log.split('\n')) {
    if (line.startsWith('+++ b/')) file = line.slice(6);
    if (!line.startsWith('+') || line.startsWith('+++') || skip.some((r) => r.test(file))) continue;
    for (const r of rules) if (r.re.test(line)) findings.push(`history ${file}: ${r.name}`);
  }
  for (const f of execSync('git log --all --name-only --format=', { encoding: 'utf8' }).split('\n'))
    if (f && forbiddenPaths.some((r) => r.test(f)))
      findings.push(`history ${f}: file must never be committed`);
}
if (findings.length) {
  console.error('Possible secrets found:\n' + findings.join('\n'));
  process.exit(1);
}
console.log(
  `secret scan: ${files.length} tracked files${process.argv.includes('--history') ? ' + full git history' : ''}, no findings`,
);
