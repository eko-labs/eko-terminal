import { describe, expect, it, vi } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import { loadRegistry, v4PoolId, type V4PoolKey } from '@eko/chain';
import { INITIALIZE_TOPIC, robinhoodAddresses, robinhoodChain, v4InitializeAbi, type QuotePrices } from '../src/chains/robinhood/index.js';
import { discoverRobinhoodCoin, findActivePonsCurves } from '../src/chains/robinhood/discover.js';
import { CURVE_BUY_TOPIC } from '../src/chains/robinhood/events.js';
import { SWAP_TOPIC, swapAbi } from '../src/chains/logs.js';
import { Tracker, type CoinState, type RawLog, type Rpc } from '../src/tracker.js';
import { Edge } from '../src/service.js';
import { buildServer } from '../src/server.js';
import { pairColumn, progressBps } from '../src/views.js';

const registry = loadRegistry();
const addrs = robinhoodAddresses(registry);
const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const txHash = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const hex = (n: number | bigint) => `0x${BigInt(n).toString(16)}` as Hex;
const offline: Rpc = { request: async () => { throw new Error('offline'); } };

const erc20MetaAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
]);
const multicallAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const curveAbi = parseAbi([
  'function token() view returns (address)',
  'function factory() view returns (address)',
  'function pairToken() view returns (address)',
  'function realQuoteReserve() view returns (uint256)',
  'function sellableTokens() view returns (uint256)',
  'function graduated() view returns (bool)',
  'function launchedAt() view returns (uint256)',
]);

function makeInitLog(key: V4PoolKey, block: number, ts: number, tick = -180_000, tx = 1): RawLog {
  const id = v4PoolId(key);
  const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(1.0001 ** tick) * 2 ** 48)) * 2n ** 48n;
  const topics = encodeEventTopics({ abi: v4InitializeAbi, eventName: 'Initialize', args: { id, currency0: key.currency0, currency1: key.currency1 } }) as Hex[];
  const data = encodeAbiParameters(
    [{ type: 'uint24' }, { type: 'int24' }, { type: 'address' }, { type: 'uint160' }, { type: 'int24' }],
    [key.fee, key.tickSpacing, key.hooks, sqrtPriceX96, tick],
  );
  return { address: addrs.poolManager, topics, data, blockNumber: hex(block), transactionHash: txHash(tx), logIndex: '0x1', blockTimestamp: hex(ts) };
}

function makeSwapLog(poolId: Hex, amount0: bigint, amount1: bigint, sqrtPriceX96: bigint, block: number, ts: number, tx: number): RawLog {
  const topics = encodeEventTopics({ abi: swapAbi, eventName: 'Swap', args: { id: poolId, sender: addrs.router } }) as Hex[];
  const data = encodeAbiParameters(
    [{ type: 'int128' }, { type: 'int128' }, { type: 'uint160' }, { type: 'uint128' }, { type: 'int24' }, { type: 'uint24' }],
    [amount0, amount1, sqrtPriceX96, 10n ** 18n, -180_000, 3000],
  );
  return { address: addrs.poolManager, topics, data, blockNumber: hex(block), transactionHash: txHash(tx), logIndex: '0x2', blockTimestamp: hex(ts) };
}

function fakeQuotes(map: Record<string, { symbol: string; decimals: number; kind: 'ETH' | 'USDG' | 'stock_token'; ethPer: number }>): QuotePrices {
  return {
    asset: (q: Address) => { const p = map[q.toLowerCase()]; return p ? { address: getAddress(q), ...p } : null; },
    ethPer: (q: Address) => map[q.toLowerCase()]?.ethPer ?? null,
    want: () => undefined,
    isRejected: () => false,
    refresh: async () => undefined,
  } as unknown as QuotePrices;
}

describe('universal Robinhood Uniswap v4 ingestion (more_launchpads)', () => {
  it('indexes direct hookless pools, custom-hook launcher pools, and alternate-router long.xyz pools while skipping core quote pairs', () => {
    const stockToken = addr(0x5001);
    const quotes = fakeQuotes({ [stockToken.toLowerCase()]: { symbol: 'SPCX', decimals: 18, kind: 'stock_token', ethPer: 0.05 } });
    const chain = robinhoodChain(registry, { moreLaunchpads: true, quotes });
    const now = 1_797_450_000;
    const tracker = new Tracker(offline, chain, { now: () => now });

    const hooklessToken = addr(0x1001);
    const customHookToken = addr(0x1002);
    const altLongToken = addr(0x9003); // sorts after stockToken
    const customHook = addr(0xb496);

    const hooklessKey: V4PoolKey = { currency0: zeroAddress, currency1: hooklessToken, fee: 3000, tickSpacing: 60, hooks: zeroAddress };
    const customKey: V4PoolKey = { currency0: zeroAddress, currency1: customHookToken, fee: 10000, tickSpacing: 200, hooks: customHook };
    const altLongKey: V4PoolKey = { currency0: stockToken, currency1: altLongToken, fee: 0x800000, tickSpacing: 200, hooks: addrs.longHook };
    const usdgEthKey: V4PoolKey = { currency0: zeroAddress, currency1: addrs.usdg, fee: 100, tickSpacing: 1, hooks: zeroAddress };
    const wethEthKey: V4PoolKey = { currency0: zeroAddress, currency1: addrs.weth, fee: 100, tickSpacing: 1, hooks: zeroAddress };

    const logs = [
      makeInitLog(hooklessKey, 100, now - 120, -180_000, 1),
      makeInitLog(customKey, 101, now - 110, -180_000, 2),
      makeInitLog(altLongKey, 102, now - 100, -50_000, 3),
      makeInitLog(usdgEthKey, 103, now - 90, 0, 4),
      makeInitLog(wethEthKey, 104, now - 80, 0, 5),
    ];
    tracker.applyAll(logs, l => Number(BigInt(l.blockTimestamp!)));

    expect(tracker.coin(hooklessToken)).toMatchObject({ launchpad: 'other', quote: zeroAddress, poolId: v4PoolId(hooklessKey).toLowerCase() });
    expect(tracker.coin(customHookToken)).toMatchObject({ launchpad: 'other', quote: zeroAddress, poolId: v4PoolId(customKey).toLowerCase() });
    expect(tracker.coin(altLongToken)).toMatchObject({ launchpad: 'longxyz', quote: stockToken, quoteConverted: { symbol: 'SPCX', kind: 'stock_token' } });
    // Core quote assets must never be indexed as meme coins.
    expect(tracker.coin(addrs.usdg)).toBeUndefined();
    expect(tracker.coin(addrs.weth)).toBeUndefined();

    // Venue safety invariant: hookless v4 pools are tradeable; unreviewed custom hooks are checked, never traded.
    expect(() => chain.trade.precheck!(tracker.coin(hooklessToken)!)).not.toThrow();
    expect(() => chain.trade.precheck!(tracker.coin(customHookToken)!)).toThrow(/hook EKO does not trade through/);

    // Flag off preserves strict launchpad-only behavior.
    const strictTracker = new Tracker(offline, robinhoodChain(registry, { moreLaunchpads: false }), { now: () => now });
    strictTracker.applyAll(logs, l => Number(BigInt(l.blockTimestamp!)));
    expect(strictTracker.coin(hooklessToken)).toBeUndefined();
    expect(strictTracker.coin(customHookToken)).toBeUndefined();
  });
});

describe('on-demand CA discovery and Edge.resolveCoin', () => {
  it('discovers the busiest Uniswap v4 pool for an unindexed CA, hydrates metadata/swaps, and serves it on /v1/coins and /v1/search', async () => {
    const token = addr(0x2d63);
    const quietKey: V4PoolKey = { currency0: zeroAddress, currency1: token, fee: 3000, tickSpacing: 60, hooks: zeroAddress };
    const busyKey: V4PoolKey = { currency0: zeroAddress, currency1: token, fee: 10000, tickSpacing: 200, hooks: addr(0xb496) };
    const busyId = v4PoolId(busyKey).toLowerCase() as Hex;
    const now = 1_797_450_000;
    const head = 139_800_000n;
    const initBlock = 139_200_000;
    const initTs = now - 60_000;

    const quietInit = makeInitLog(quietKey, initBlock - 10, initTs - 1, -180_000, 10);
    const busyInit = makeInitLog(busyKey, initBlock, initTs, -180_000, 11);
    const sqrt = 1n << 96n;
    const swaps = [
      makeSwapLog(busyId, -(10n ** 17n), 1000n * 10n ** 18n, sqrt, initBlock + 50, initTs + 10, 20),
      makeSwapLog(busyId, -(2n * 10n ** 17n), 1900n * 10n ** 18n, sqrt, initBlock + 60, initTs + 20, 21),
    ];

    const multicallReply = encodeFunctionResult({
      abi: multicallAbi,
      functionName: 'aggregate3',
      result: [
        { success: true, returnData: encodeFunctionResult({ abi: erc20MetaAbi, functionName: 'name', result: 'Sample Token' }) },
        { success: true, returnData: encodeFunctionResult({ abi: erc20MetaAbi, functionName: 'symbol', result: 'SMPL' }) },
        { success: true, returnData: encodeFunctionResult({ abi: erc20MetaAbi, functionName: 'decimals', result: 18 }) },
        { success: true, returnData: encodeFunctionResult({ abi: erc20MetaAbi, functionName: 'totalSupply', result: 1_000_000_000n * 10n ** 18n }) },
        { success: true, returnData: `0x${'0'.repeat(64)}` as Hex },
      ],
    });

    const rpc: Rpc = {
      request: vi.fn(async ({ method, params }) => {
        if (method === 'eth_getLogs') {
          const f = (params as [{ address?: string; topics?: (string | string[] | null)[] }])[0]!;
          const t0 = f.topics?.[0];
          if (t0 === INITIALIZE_TOPIC && f.topics?.[3]?.toString().endsWith(token.slice(2).toLowerCase())) return [quietInit, busyInit];
          if (t0 === SWAP_TOPIC) return f.topics?.[1]?.toString().toLowerCase() === busyId ? swaps : [];
          return [];
        }
        if (method === 'eth_call') return multicallReply;
        return null;
      }),
    };

    const coin = await discoverRobinhoodCoin(token, head, {
      rpc, archiveRpc: rpc, addrs, nowSec: now, headTs: now, blockTimeSec: 0.102, maxTrades: 5000, maxFlows: 20_000,
      quoteOf: () => null, deployBlockFn: async () => null,
    });
    expect(coin).not.toBeNull();
    expect(coin).toMatchObject({ token, name: 'Sample Token', symbol: 'SMPL', poolId: busyId, launchpad: 'other' });
    expect(coin!.supply).toBe(1_000_000_000n * 10n ** 18n);
    expect(coin!.trades).toHaveLength(2);
    expect(coin!.pinnedUntil).toBeGreaterThan(now);

    // Wire through Edge.resolveCoin + HTTP server: coalesces concurrent lookups and serves /v1/coins/:addr & /v1/search.
    const chain = robinhoodChain(registry, { moreLaunchpads: true });
    let release!: (c: CoinState | null) => void;
    const discoverSpy = vi.fn(() => new Promise<CoinState | null>(r => { release = r; }));
    const customChain = { ...chain, discover: discoverSpy };
    const tracker = new Tracker(offline, customChain, { now: () => now });
    tracker.head = head; tracker.cursor = head; tracker.headTs = now;
    const edge = new Edge(tracker, offline, customChain, { latest: 2000, get: async () => 2000 }, { now: () => now * 1000 });

    const p1 = edge.resolveCoin(token);
    const p2 = edge.resolveCoin(token.toLowerCase());
    release(coin);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(discoverSpy).toHaveBeenCalledTimes(1);
    expect(r1?.token).toBe(token);
    expect(r2?.token).toBe(token);

    // Negative cache: a missing address is not re-queried for 5 minutes.
    const missAddr = addr(0xdead1);
    const missSpy = vi.fn().mockResolvedValue(null);
    const missChain = { ...chain, discover: missSpy };
    const missTracker = new Tracker(offline, missChain, { now: () => now });
    missTracker.head = head; missTracker.cursor = head;
    const missEdge = new Edge(missTracker, offline, missChain, { latest: 2000, get: async () => 2000 }, { now: () => now * 1000 });
    expect(await missEdge.resolveCoin(missAddr)).toBeUndefined();
    expect(await missEdge.resolveCoin(missAddr)).toBeUndefined();
    expect(missSpy).toHaveBeenCalledTimes(1);

    // HTTP /v1/search and /v1/radar/:address return the adopted coin cleanly.
    const app = buildServer(edge);
    try {
      const searchRes = await app.inject({ method: 'GET', url: `/v1/search?q=${token}` });
      expect(searchRes.statusCode).toBe(200);
      expect(searchRes.json().rows).toHaveLength(1);
      expect(searchRes.json().rows[0].address).toBe(token);

      const radarRes = await app.inject({ method: 'GET', url: `/v1/radar/${token}` });
      expect(radarRes.statusCode).toBe(200);
      expect(radarRes.json().row.address).toBe(token);
    } finally {
      await app.close();
    }
  });
});

describe('active Pons bonding curves and About to graduate column', () => {
  it('retains active filling Pons curves past 25h, places >=10% curves in near_grad, and finds filling curves via findActivePonsCurves', async () => {
    const chain = robinhoodChain(registry, { moreLaunchpads: true });
    const now = 1_797_450_000;
    const tracker = new Tracker(offline, chain, { now: () => now, maxCoins: 3 });

    const fillingToken = addr(0x3001);
    const curveAddr = addr(0x4001);
    const oldTs = now - 48 * 3600; // 48 hours old (>25h keepSec!)
    const fillingCoin: CoinState = {
      launchpad: 'pons', key: null, poolId: `0x${'0'.repeat(64)}`, flipped: false, supplyFromMints: false,
      supply: 10n ** 27n, launcher: addrs.factory, manager: addrs.poolManager, token: fillingToken, creator: addr(0x5),
      quote: zeroAddress, configId: 0n, firstBuyIn: 0n, firstBuyOut: 0n, feeRecipient: addr(0x5), feeLocked: false,
      block: 100, ts: oldTs, tx: txHash(1), trades: [], netHype: 0.63, sqrtPriceX96: null, graduated: false,
      name: 'Runner', symbol: 'RUN', flows: [],
      curve: { address: curveAddr, graduationThreshold: 42n * 10n ** 17n, realQuoteReserve: 63n * 10n ** 16n, realTokenReserve: 5n * 10n ** 26n }, // 15% full
    };
    tracker.adopt(fillingCoin);

    // Must stay in memory past 25h because curve is >=10% full.
    (tracker as unknown as { prune(): void }).prune();
    expect(tracker.coin(fillingToken)).toBeDefined();

    // Must appear in near_grad with Robinhood's calibrated 10% (1000 bps) threshold.
    const ctx = { nowSec: now, head: 200, hypeUsd: 2000, native: 'ETH' as const, nearGradBps: chain.profile.nearGradBps };
    expect(chain.profile.nearGradBps).toBe(1000);
    expect(progressBps(fillingCoin, ctx)).toBe(1500);
    expect(pairColumn(fillingCoin, ctx)).toBe('near_grad');

    // findActivePonsCurves detects an untracked filling curve from CurveBuy logs + Multicall3.
    const mcRes = encodeFunctionResult({
      abi: multicallAbi,
      functionName: 'aggregate3',
      result: [
        { success: true, returnData: encodeFunctionResult({ abi: curveAbi, functionName: 'token', result: fillingToken }) },
        { success: true, returnData: encodeFunctionResult({ abi: curveAbi, functionName: 'factory', result: addrs.factory }) },
        { success: true, returnData: encodeFunctionResult({ abi: curveAbi, functionName: 'pairToken', result: zeroAddress }) },
        { success: true, returnData: encodeFunctionResult({ abi: curveAbi, functionName: 'realQuoteReserve', result: 18n * 10n ** 17n }) },
        { success: true, returnData: encodeFunctionResult({ abi: curveAbi, functionName: 'sellableTokens', result: 4n * 10n ** 26n }) },
        { success: true, returnData: encodeFunctionResult({ abi: curveAbi, functionName: 'graduated', result: false }) },
        { success: true, returnData: encodeFunctionResult({ abi: curveAbi, functionName: 'launchedAt', result: BigInt(oldTs) }) },
      ],
    });
    const curveRpc: Rpc = {
      request: vi.fn(async ({ method, params }) => {
        if (method === 'eth_getLogs') {
          const f = (params as [{ topics?: string[] }])[0]!;
          if (f.topics?.[0] === CURVE_BUY_TOPIC) {
            return [{ address: curveAddr, topics: [CURVE_BUY_TOPIC], data: '0x', blockNumber: '0x100', transactionHash: txHash(99), logIndex: '0x0' }];
          }
          return [];
        }
        if (method === 'eth_call') return mcRes;
        return null;
      }),
    };
    const foundCurves = await findActivePonsCurves(curveRpc, addrs, 50_000n, { token: () => false, pool: () => false });
    expect(foundCurves).toHaveLength(1);
    expect(foundCurves[0]).toMatchObject({ curve: curveAddr, token: fillingToken, realQuoteReserve: 18n * 10n ** 17n });

    // Tracker maxCoins eviction keeps pinned & active coins while dropping dead unpinned coins.
    const mkDead = (n: number, ts: number, pinnedUntil?: number): CoinState => ({
      ...fillingCoin, token: addr(0x6000 + n), curve: undefined, poolId: txHash(6000 + n), ts, netHype: 0,
      ...(pinnedUntil ? { pinnedUntil } : {}),
    });
    tracker.adopt(mkDead(1, now - 100));
    tracker.adopt(mkDead(2, now - 50));
    tracker.adopt(mkDead(3, now - 200, now + 3600)); // pinned!
    (tracker as unknown as { prune(): void }).prune();
    expect(tracker.coins.size).toBe(3);
    expect(tracker.coin(addr(0x6003))).toBeDefined(); // pinned survived
    expect(tracker.coin(addr(0x6001))).toBeUndefined(); // oldest dead evicted
  });
});
