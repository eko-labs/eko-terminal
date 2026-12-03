import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { zeroAddress, type Address, type Hex } from 'viem';
import { EdgeSnapshotDb } from '../src/snapshot-db.js';
import { FULL_WARM_BELOW, NO_POOL, Tracker, type CoinState, type Rpc } from '../src/tracker.js';
import type { SavedProbe } from '../src/probe-snapshot.js';
import { robinhoodChain } from '../src/chains/robinhood/index.js';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const txHash = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

function sampleCoin(n: number, block: number, ts: number): CoinState {
  return {
    launchpad: 'pons',
    key: null,
    flipped: false,
    supplyFromMints: false,
    launcher: addr(1),
    manager: addr(2),
    token: addr(1000 + n),
    creator: addr(2000 + n),
    poolId: NO_POOL,
    quote: zeroAddress,
    supply: 1_000_000_000n * 10n ** 18n,
    configId: 0n,
    firstBuyIn: 0n,
    firstBuyOut: 0n,
    feeRecipient: addr(3),
    feeLocked: true,
    block,
    ts,
    tx: txHash(n),
    trades: [{ block, ts, sender: addr(3000 + n), side: 'buy', hype: 0.5, tokens: 1000, priceHype: 0.0005, tx: txHash(10000 + n) }],
    netHype: 0.5,
    sqrtPriceX96: null,
    graduated: false,
    name: `Token ${n}`,
    symbol: `TK${n}`,
    flows: [{ tx: txHash(10000 + n), block, ts, from: zeroAddress, to: addr(3000 + n), value: 1000n * 10n ** 18n }],
  };
}

describe('EdgeSnapshotDb (SQLite WAL incremental persistence)', () => {
  it('writes only dirty coins and probes, deletes pruned ones, and restores cursor + bigints', () => {
    const db = new DatabaseSync(':memory:');
    const snap = new EdgeSnapshotDb(db);
    const noopRpc: Rpc = { async request() { return '0x0'; } };
    const tracker = new Tracker(noopRpc, robinhoodChain());
    const c1 = sampleCoin(1, 5000, 1_794_000_000);
    const c2 = sampleCoin(2, 5001, 1_794_000_005);
    tracker.coins.set(c1.token.toLowerCase(), c1);
    tracker.coins.set(c2.token.toLowerCase(), c2);
    tracker.cursor = 5050n;

    // First flush writes both coins and cursor.
    expect(snap.saveCoins(tracker, 1_794_000_010)).toEqual({ written: 2, deleted: 0, total: 2 });
    // Second flush with no mutations writes nothing.
    expect(snap.saveCoins(tracker, 1_794_000_020)).toEqual({ written: 0, deleted: 0, total: 2 });

    // Mutate only c1 and prune c2.
    c1.graduated = true;
    c1.graduatedTs = 1_794_000_025;
    tracker.coins.delete(c2.token.toLowerCase());
    tracker.cursor = 5060n;
    expect(snap.saveCoins(tracker, 1_794_000_030)).toEqual({ written: 1, deleted: 1, total: 1 });

    // Probes + day tally incremental save and reload.
    const probe: SavedProbe = {
      token: c1.token,
      trades: 1,
      probe: { at: '2026-12-03T12:00:00.000Z', block: 5060, name: 'Token 1', symbol: 'TK1', key: null, config: null, currentBuyFeePips: null, probe: null, probeUsd: 1000, tips: { [txHash(1)]: 123 } },
    };
    const source = { savedProbes: () => [probe], today: () => ({ day: '2026-12-03', assessed: 42, honeypotsRefused: 3 }) };
    expect(snap.saveProbes(source, 1_794_000_030)).toEqual({ written: 1, deleted: 0, total: 1 });
    expect(snap.saveProbes(source, 1_794_000_040)).toEqual({ written: 0, deleted: 0, total: 1 });

    // Fresh instance reading the same DB recovers exact bigints, cursor, probes, and day tally.
    const reload = new EdgeSnapshotDb(db);
    const loaded = reload.loadCoins();
    expect(loaded.cursor).toBe(5060n);
    expect(loaded.coins).toHaveLength(1);
    expect(loaded.coins[0]!.supply).toBe(c1.supply);
    expect(loaded.coins[0]!.graduated).toBe(true);
    expect(loaded.coins[0]!.flows[0]!.value).toBe(1000n * 10n ** 18n);

    const probes = reload.loadProbes(new Set([c1.token.toLowerCase()]), Date.parse('2026-12-03T12:05:00.000Z'));
    expect(probes).toHaveLength(1);
    expect(probes[0]!.probe.tips[txHash(1)]).toBe(123);
    expect(reload.loadedDay).toEqual({ day: '2026-12-03', assessed: 42, honeypotsRefused: 3 });
    db.close();
  });

  it('fast-resumes Tracker.start() from saved cursor minus 20-block overlap when warm', async () => {
    const head = 100_000n;
    const savedCursor = 99_900n;
    const nowSec = 1_794_000_500;
    const logRanges: [bigint, bigint][] = [];
    const rpc: Rpc = {
      async request({ method, params }) {
        if (method === 'eth_blockNumber') return `0x${head.toString(16)}`;
        if (method === 'eth_getBlockByNumber') return { timestamp: `0x${nowSec.toString(16)}` };
        if (method === 'eth_getLogs') {
          const filter = params[0] as { fromBlock: Hex; toBlock: Hex };
          logRanges.push([BigInt(filter.fromBlock), BigInt(filter.toBlock)]);
          return [];
        }
        return '0x0';
      },
    };
    const tracker = new Tracker(rpc, robinhoodChain(), { backfillBlocks: 32_400, chunk: 500, now: () => nowSec });
    const warmCoins = Array.from({ length: FULL_WARM_BELOW }, (_, i) => sampleCoin(i + 1, Number(savedCursor) - 500, nowSec - 600));
    tracker.seed(warmCoins, savedCursor);
    await tracker.start();

    expect(tracker.restored).toBe(FULL_WARM_BELOW);
    expect(tracker.cursor).toBe(head);
    // Earliest replayed block should be savedCursor - 20 + 1 = 99_881, NOT head - 32_400 = 67_600!
    const minFrom = logRanges.reduce((m, [from]) => (from < m ? from : m), head);
    expect(minFrom).toBe(savedCursor - 20n + 1n);
  });
});
