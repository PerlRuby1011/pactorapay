import type { PublicClient } from 'viem';

/**
 * Aevum's public RPC rejects eth_getLogs ranges wider than 1,000 blocks ("block range too large, max range: 1000",
 * observed 2026-12-08). At ~1 s blocks that is ~17 minutes, so every "events since deployment" query must be split.
 */
export const MAX_LOG_RANGE = BigInt(process.env.LOG_RANGE_LIMIT ?? 1000);
const CONCURRENCY = 4;

type EventsParams = Parameters<PublicClient['getContractEvents']>[0];
type EventLog = Awaited<ReturnType<PublicClient['getContractEvents']>>[number];

/** getContractEvents over [fromBlock, toBlock] in ≤ MAX_LOG_RANGE windows, bounded concurrency, ordered result. */
export async function getEventsChunked(
  client: PublicClient,
  params: Omit<EventsParams, 'fromBlock' | 'toBlock'>,
  fromBlock: bigint,
  toBlock?: bigint,
): Promise<EventLog[]> {
  const end = toBlock ?? (await client.getBlockNumber({ cacheTime: 0 }));
  if (end < fromBlock) return [];
  const windows: [bigint, bigint][] = [];
  for (let a = fromBlock; a <= end; a += MAX_LOG_RANGE) {
    const b = a + MAX_LOG_RANGE - 1n;
    windows.push([a, b > end ? end : b]);
  }
  const out: EventLog[][] = new Array(windows.length);
  let next = 0;
  const worker = async () => {
    while (next < windows.length) {
      const i = next++;
      const [a, b] = windows[i]!;
      out[i] = (await client.getContractEvents({
        ...(params as object),
        fromBlock: a,
        toBlock: b,
      } as never)) as EventLog[];
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, windows.length) }, worker));
  return out.flat();
}

/**
 * Incremental cache for repeated scans of the same filter (the agent re-reads purchases every step).
 * Each call rescans only new blocks plus the last `reorgDepth` blocks, so a reorg cannot leave stale logs behind.
 */
export class EventLogCache {
  private cache = new Map<string, { scannedTo: bigint; logs: EventLog[] }>();
  constructor(
    private client: PublicClient,
    private reorgDepth = 64n,
  ) {}

  async get(
    key: string,
    params: Omit<EventsParams, 'fromBlock' | 'toBlock'>,
    fromBlock: bigint,
  ): Promise<EventLog[]> {
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    const prior = this.cache.get(key);
    const start = prior
      ? prior.scannedTo - this.reorgDepth > fromBlock
        ? prior.scannedTo - this.reorgDepth
        : fromBlock
      : fromBlock;
    const kept = prior ? prior.logs.filter((l) => (l.blockNumber ?? 0n) < start) : [];
    const fresh = await getEventsChunked(this.client, params, start, head);
    const logs = kept.concat(fresh);
    this.cache.set(key, { scannedTo: head, logs });
    return logs;
  }
}
