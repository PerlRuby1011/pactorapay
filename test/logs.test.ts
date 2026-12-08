import { describe, expect, it } from 'vitest';
import { EventLogCache, getEventsChunked } from '../src/adapters/chain/logs.ts';

/** Fake client that, like Aevum's RPC, rejects ranges wider than 1,000 blocks. Logs sit at blocks 5, 1500, 2999. */
function fakeClient(head: bigint) {
  const calls: [bigint, bigint][] = [];
  const at = [5n, 1500n, 2999n];
  return {
    calls,
    setHead: (h: bigint) => (head = h),
    client: {
      getBlockNumber: async () => head,
      getContractEvents: async (p: { fromBlock: bigint; toBlock: bigint }) => {
        if (p.toBlock - p.fromBlock + 1n > 1000n) throw new Error('block range too large, max range: 1000');
        calls.push([p.fromBlock, p.toBlock]);
        return at.filter((b) => b >= p.fromBlock && b <= p.toBlock).map((b) => ({ blockNumber: b }));
      },
    },
  };
}

describe('chunked event-log reads (Aevum 1,000-block limit)', () => {
  it('splits into ≤1000-block windows that cover the range exactly once', async () => {
    const f = fakeClient(3000n);
    const logs = await getEventsChunked(f.client as never, { abi: [] } as never, 0n);
    expect(logs.map((l) => l.blockNumber)).toEqual([5n, 1500n, 2999n]);
    const sorted = [...f.calls].sort((a, b) => Number(a[0] - b[0]));
    expect(sorted[0]![0]).toBe(0n);
    expect(sorted.at(-1)![1]).toBe(3000n);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]![0]).toBe(sorted[i - 1]![1] + 1n);
  });

  it('incremental cache rescans only new blocks plus the reorg window', async () => {
    const f = fakeClient(3000n);
    const cache = new EventLogCache(f.client as never, 64n);
    expect((await cache.get('k', { abi: [] } as never, 0n)).length).toBe(3);
    f.calls.length = 0;
    f.setHead(3500n);
    expect((await cache.get('k', { abi: [] } as never, 0n)).length).toBe(3); // no duplicates
    expect(Math.min(...f.calls.map((c) => Number(c[0])))).toBe(3000 - 64);
  });
});
