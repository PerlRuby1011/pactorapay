import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = Database.Database;

/** Forward-only migrations. Each entry runs once inside a transaction. */
const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE operations (
  op_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('purchase','submit','request_review','attack_demo')),
  invoice_id TEXT NOT NULL,
  request_id TEXT,
  from_addr TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('planned','submitted','confirmed','failed','unknown')),
  tx_hash TEXT,
  nonce INTEGER,
  raw_tx TEXT,
  block_number TEXT,
  block_hash TEXT,
  error_code TEXT,
  error_message TEXT,
  thread_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX operations_invoice ON operations(invoice_id);
CREATE UNIQUE INDEX operations_tx_hash ON operations(tx_hash) WHERE tx_hash IS NOT NULL;
CREATE TABLE quotes (
  request_id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX quotes_invoice ON quotes(invoice_id, created_at);
CREATE TABLE reports (
  request_id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
CREATE TABLE activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id TEXT NOT NULL,
  thread_id TEXT,
  kind TEXT NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  data_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX activity_invoice ON activity(invoice_id, id);
CREATE TABLE leases (
  lease_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE agent_runs (
  thread_id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','awaiting_review','done','failed')),
  model TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0,
  llm_calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  error TEXT
);
CREATE INDEX agent_runs_invoice ON agent_runs(invoice_id);
CREATE TABLE auth_challenges (
  nonce TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  csrf TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`,
  },
];

export function openDb(path: string, opts: { appSchema?: boolean } = {}): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL'); // local disk only; never on network storage
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  if (opts.appSchema !== false) migrate(db);
  return db;
}

export function migrate(db: DB) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)',
  );
  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((r) => (r as { version: number }).version),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        m.version,
        Date.now(),
      );
    })();
  }
}

/**
 * Binds a database to one chain + contract. A journal must never mix chains: invoice IDs restart per deployment.
 * Throws if the database already belongs to a different scope.
 */
export function bindScope(db: DB, scope: string) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  const row = db.prepare("SELECT v FROM meta WHERE k = 'scope'").get() as { v: string } | undefined;
  if (row && row.v.toLowerCase() !== scope.toLowerCase())
    throw new Error(
      `database belongs to ${row.v}, not ${scope}; use a separate PROOFPAY_DATA_DIR per chain/deployment`,
    );
  if (!row) db.prepare("INSERT INTO meta (k, v) VALUES ('scope', ?)").run(scope);
}

export const currentSchemaVersion = () => MIGRATIONS.at(-1)!.version;

/** SQLite-safe online backup (uses the backup API, consistent under WAL). */
export async function backupDb(db: DB, dest: string) {
  mkdirSync(dirname(dest), { recursive: true });
  await db.backup(dest);
}
