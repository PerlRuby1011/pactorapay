// Online, consistent backup of the app database using the SQLite backup API (safe under WAL).
//   npm run db:backup            → data/backups/app-<timestamp>.db
import { join } from 'node:path';
import { DATA_DIR, ROOT } from '../src/config.ts';
import { backupDb, openDb } from '../src/adapters/db/sqlite.ts';

const db = openDb(join(DATA_DIR, 'app.db'));
const dest = join(ROOT, 'data', 'backups', `app-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
await backupDb(db, dest);
db.close();
console.log(`backup written: ${dest}`);
