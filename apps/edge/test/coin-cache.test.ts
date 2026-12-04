import { afterEach, describe, expect, it, vi } from 'vitest';
import { zeroAddress, type Address, type Hex } from 'viem';
import type { FastifyInstance } from 'fastify';
import { loadElysiumRegistry } from '@eko/chain';
import { FlowSchema } from '@eko/shared';
import { Tracker, type CoinState, type Rpc } from '../src/tracker.js';
import { Edge } from '../src/service.js';
import { HypeUsd } from '../src/hype.js';
import { buildServer } from '../src/server.js';

const registry = loadElysiumRegistry();
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map(a => a.close()));
});

function addr(n: number): Address {
  return `0x${n.toString(16).padStart(40, '0')}` as Address;
}

function txHash(n: number): Hex {
  return `0x${n.toString(16).padStart(64, '0')}` as Hex;
}

function makeCoin(n: number, opts: Partial<CoinState> = {}): CoinState {
  const token = addr(n);
  const ts = opts.ts ?? 1_700_000_000;
  return {
    launchpad: 'pons',
    key: null,
    flipped: false,
    supplyFromMints: false,
    launcher: addr(0x9991),
    manager: addr(0x9992),
    token,
    creator: addr(0x8881),
    poolId: `0x${'0'.repeat(64)}` as Hex,
    quote: zeroAddress,
    supply: 1_000_000_000n * 10n ** 18n,
    configId: 0n,
    firstBuyIn: 0n,
    firstBuyOut: 0n,
    feeRecipient: addr(0x7771),
    feeLocked: false,
    block: 100 + n,
    ts,
    tx: txHash(n),
    trades: [
      { ts: ts + 10, block: 101 + n, tx: txHash(1000 + n), sender: addr(0x5000 + n), side: 'buy', hype: 2, tokens: 20_000, priceHype: 0.0001 },
      { ts: ts + 70, block: 102 + n, tx: txHash(1100 + n), sender: addr(0x5000 + n), side: 'buy', hype: 3, tokens: 25_000, priceHype: 0.00012 },
    ],
    netHype: 5,
    sqrtPriceX96: null,
    graduated: false,
    name: `Token ${n}`,
    symbol: `TK${n}`,
    flows: [
      { tx: txHash(1000 + n), block: 101 + n, ts: ts + 10, from: addr(0x9992).toLowerCase(), to: addr(0x4001).toLowerCase(), value: 20_000n * 10n ** 18n },
    ],
    curve: {
      address: addr(0x6000 + n),
      graduationThreshold: 100n * 10n ** 18n,
      realQuoteReserve: 10n * 10n ** 18n,
      realTokenReserve: 500_000_000n * 10n ** 18n,
    },
    ...opts,
  };
}

async function setup(initialMs = 1_700_000_100_000) {
  let clock = initialMs;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
  const tracker = new Tracker(rpc, registry);
  tracker.head = 1000n;
  const hype = new HypeUsd(async () => new Response(JSON.stringify({ HYPE: '25' })));
  await hype.get();
  const edge = new Edge(tracker, rpc, registry, hype, { now });
  const app = buildServer(edge);
  apps.push(app);
  await app.ready();
  return { app, edge, tracker, advance };
}

describe('Coin hot-cache for /candles and /flow', () => {
  it('caches /v1/coins/:address/candles across repeated calls in the same 5s bucket, invalidates immediately on new trades, preserves exact historical slices, and bounds entries to 12', async () => {
    const { app, tracker } = await setup(1_700_000_100_000);
    const coin = makeCoin(1);
    const coinAddr = coin.token.toLowerCase();
    tracker.coins.set(coinAddr, coin);

    // Spy on unitScale(coin) via decimals getter: invoked only when barsFromTrades runs (cache miss).
    let decimalsReads = 0;
    Object.defineProperty(coin, 'decimals', {
      configurable: true,
      enumerable: true,
      get() { decimalsReads++; return 18; },
    });

    // 1st call -> cache miss (computes bars).
    const r1 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=0&to=1700000100` });
    expect(r1.statusCode).toBe(200);
    const b1 = r1.json();
    expect(b1.bars).toHaveLength(2);
    expect(b1.asOfBlock).toBe(1000);
    expect(decimalsReads).toBe(1);

    // 2nd call within the same 5s toBucket (100..104 -> bucket 340000020) -> cache hit (no recompute).
    const r2 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=0&to=1700000103` });
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual(b1);
    expect(decimalsReads).toBe(1);

    // Head advances with no new trades -> still cache hit, but asOfBlock stays fresh.
    tracker.head = 1005n;
    const r3 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=0&to=1700000103` });
    expect(r3.statusCode).toBe(200);
    expect(r3.json()).toEqual({ ...b1, asOfBlock: 1005 });
    expect(decimalsReads).toBe(1);

    // New trade lands -> immediately invalidates via activityKey(coin), recomputes and reflects new bar.
    coin.trades.push({
      ts: 1_700_000_130,
      block: 1006,
      tx: txHash(2001),
      sender: addr(0x5555),
      side: 'buy',
      hype: 4,
      tokens: 20_000,
      priceHype: 0.0002,
    });
    const r4 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=0&to=1700000132` });
    expect(r4.statusCode).toBe(200);
    const b4 = r4.json();
    expect(b4.bars).toHaveLength(3);
    expect(b4.lastTradeTs).toBe(1_700_000_130);
    expect(b4.bars.at(-1).c).toBeCloseTo(0.0002 * 25, 10);
    expect(decimalsReads).toBe(2);

    // Historical slice (to < lastTradeTs) is NOT bucketed across trades -> exact bars returned.
    const rHist1 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=0&to=1700000010` });
    const rHist2 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=0&to=1700000070` });
    expect(rHist1.json().bars).toHaveLength(1);
    expect(rHist2.json().bars).toHaveLength(2);
    expect(decimalsReads).toBe(4);

    // Bounded to 12 entries per coin: fill 12 distinct `from` keys, then add a 13th and verify the 1st was evicted.
    const beforeFill = decimalsReads;
    for (let i = 1; i <= 12; i++) {
      await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=${i}&to=1700000135` });
    }
    expect(decimalsReads).toBe(beforeFill + 12);
    // Hitting key #12 is a cache hit.
    await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=12&to=1700000135` });
    expect(decimalsReads).toBe(beforeFill + 12);
    // Adding key #13 evicts key #1 (LRU).
    await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=13&to=1700000135` });
    expect(decimalsReads).toBe(beforeFill + 13);
    // Re-requesting evicted key #1 is now a cache miss.
    await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/candles?tf=1m&from=1&to=1700000135` });
    expect(decimalsReads).toBe(beforeFill + 14);
  });

  it('caches /v1/coins/:address/flow across repeated calls in the same 5s window and invalidates immediately on new trades or next 5s bucket', async () => {
    const { app, edge, tracker, advance } = await setup(1_700_000_100_000);
    const coin = makeCoin(2);
    const coinAddr = coin.token.toLowerCase();
    tracker.coins.set(coinAddr, coin);

    const excludedSpy = vi.spyOn(edge.chain, 'excluded');

    // 1st call -> cache miss.
    const r1 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/flow?window=1h` });
    expect(r1.statusCode).toBe(200);
    const f1 = FlowSchema.parse(r1.json());
    expect(f1.window).toBe('1h');
    expect(f1.activity?.buys).toBe(2);
    expect(f1.meta?.asOfBlock).toBe(1000);
    expect(excludedSpy).toHaveBeenCalledTimes(1);

    // 2nd call within same 5s nowSec bucket -> cache hit (identical response, no recompute).
    advance(2000);
    const r2 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/flow?window=1h` });
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual(f1);
    expect(excludedSpy).toHaveBeenCalledTimes(1);

    // Head advances -> still cache hit, meta.asOfBlock stays fresh.
    tracker.head = 1002n;
    const r3 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/flow?window=1h` });
    expect(r3.statusCode).toBe(200);
    const f3 = FlowSchema.parse(r3.json());
    expect(f3.meta?.asOfBlock).toBe(1002);
    expect(excludedSpy).toHaveBeenCalledTimes(1);

    // New trade arrives -> immediate invalidation via activityKey(coin) inside the SAME 5s bucket!
    coin.trades.push({
      ts: 1_700_000_102,
      block: 1003,
      tx: txHash(3001),
      sender: addr(0x5556),
      side: 'sell',
      hype: 1.5,
      tokens: 10_000,
      priceHype: 0.00011,
    });
    const r4 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/flow?window=1h` });
    expect(r4.statusCode).toBe(200);
    const f4 = FlowSchema.parse(r4.json());
    expect(f4.activity?.sells).toBe(1);
    expect(f4.activity?.sellUsd).toBeCloseTo(1.5 * 25, 2);
    expect(excludedSpy).toHaveBeenCalledTimes(2);

    // Advancing clock into the next 5s bucket invalidates and recomputes.
    advance(5000);
    const r5 = await app.inject({ method: 'GET', url: `/v1/coins/${coinAddr}/flow?window=1h` });
    expect(r5.statusCode).toBe(200);
    expect(excludedSpy).toHaveBeenCalledTimes(3);
  });
});
