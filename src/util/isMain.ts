import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** True when the module is the process entry point (robust to spaces/URL-encoding in paths). */
export const isMain = (metaUrl: string) =>
  !!process.argv[1] && fileURLToPath(metaUrl) === resolve(process.argv[1]);
