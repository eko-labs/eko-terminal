import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, encodeFunctionResult, getAddress, keccak256, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import { loadRegistry, v4PoolId } from '@eko/chain';
import quoted from './fixtures/robinhood/longxyz-quoted.json' with { type: 'json' };
import ponsGrad from './fixtures/robinhood/pons-graduation.json' with { type: 'json' };
import {
  ACTIVE_COIN_LOG_LIMIT, CANONICAL_STOCK_TOKENS, MISSING_COIN_LOG_LIMIT, MISSING_MAX_COINS_PER_TICK, MISSING_MAX_PAGES,
  pickStockPrice, QuotePrices, robinhoodAddresses, robinhoodChain, ROBINHOOD_STOCK_TOKEN,
  TOKEN_LAUNCHED_TOPIC, v3ActiveQuoteDepthUsd, v3TokenPrice, v3TwapTokenPrice,
} from '../src/chains/robinhood/index.js';
import { ponsPoolKey } from '../src/chains/robinhood/trade.js';
import { SWAP_TOPIC, TRANSFER_TOPIC } from '../src/chains/logs.js';
import type { TrackerCore } from '../src/chains/types.js';
import type { RawLog, Rpc } from '../src/tracker.js';

const registry = loadRegistry();
const addrs = robinhoodAddresses(registry);
const v3Factory = registry.requireAddress('uniswapV3.factory');

const reading = (symbol: string, quote: string, fee: number) =>
  quoted.pricing.find(p => p.symbol === symbol && p.quote === quote && p.fee === fee)!;

const ETH_USD = v3TokenPrice(BigInt(reading('WETH', 'USDG', 100).sqrtPriceX96), true, 18, 6);
const TTWO_USD = v3TokenPrice(BigInt(reading('TTWO', 'USDG', 3000).sqrtPriceX96), true, 18, 6);

const quoteAbi = parseAbi([
  'function getPool(address, address, uint24) view returns (address)',
  'function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  'function liquidity() view returns (uint128)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);
const mcAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);

const tickForSqrt = (sqrtPriceX96: bigint): bigint =>
  BigInt(Math.round(Math.log((Number(sqrtPriceX96) / 2 ** 96) ** 2) / Math.log(1.0001)));

interface MockPool {
  address: Address;
  quote: 'USDG' | 'WETH';
  fee: number;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  balance: bigint;
  /** Override TWAP tick; defaults to matching sqrtPriceX96. Set `observeRevert: true` to simulate cardinality=1. */
  twapTick?: bigint;
  observeRevert?: boolean;
}

function mockQuoteRpc(opts: {
  tokens: Record<string, { code: Hex; beacon: Hex; symbol: string; decimals?: number; pools: MockPool[] }>;
}) {
  const byToken = new Map(Object.entries(opts.tokens).map(([a, v]) => [getAddress(a).toLowerCase(), v]));
  const byPool = new Map<string, MockPool>();
  for (const t of byToken.values()) for (const p of t.pools) byPool.set(p.address.toLowerCase(), p);
  const rpcCalls: { method: string; target?: string }[] = [];

  const rpc: Rpc = {
    async request({ method, params }) {
      const [first] = params as [unknown];
      if (method === 'eth_getCode') {
        const addr = getAddress(first as string).toLowerCase();
        rpcCalls.push({ method, target: addr });
        return byToken.get(addr)?.code ?? '0x';
      }
      if (method === 'eth_getStorageAt') {
        const addr = getAddress(first as string).toLowerCase();
        rpcCalls.push({ method, target: addr });
        const b = byToken.get(addr)?.beacon;
        return b ? (`0x${'0'.repeat(24)}${b.slice(2).toLowerCase()}` as Hex) : (`0x${'0'.repeat(64)}` as Hex);
      }
      if (method !== 'eth_call') throw new Error(`unexpected RPC method ${method}`);
      rpcCalls.push({ method });
      const { args: [calls] } = decodeFunctionData({ abi: mcAbi, data: (first as { data: Hex }).data });
      const results = calls.map(c => {
        const { functionName, args } = decodeFunctionData({ abi: quoteAbi, data: c.callData });
        const ok = (result: unknown) => ({
          success: true,
          returnData: encodeFunctionResult({ abi: quoteAbi, functionName, result } as never) as Hex,
        });
        if (functionName === 'decimals') {
          const t = byToken.get(c.target.toLowerCase());
          return t ? ok(t.decimals ?? 18) : { success: false, returnData: '0x' as Hex };
        }
        if (functionName === 'symbol') {
          const t = byToken.get(c.target.toLowerCase());
          return t ? ok(t.symbol) : { success: false, returnData: '0x' as Hex };
        }
        if (functionName === 'getPool') {
          const [token, quote, fee] = args as [Address, Address, number];
          const t = byToken.get(token.toLowerCase());
          const qKind = quote.toLowerCase() === addrs.usdg.toLowerCase() ? 'USDG' : 'WETH';
          const pool = t?.pools.find(p => p.quote === qKind && p.fee === fee);
          return ok(pool ? pool.address : zeroAddress);
        }
        if (functionName === 'slot0') {
          const p = byPool.get(c.target.toLowerCase());
          if (!p) return { success: false, returnData: '0x' as Hex };
          return ok([p.sqrtPriceX96, Number(tickForSqrt(p.sqrtPriceX96)), 0, 10, 10, 0, true]);
        }
        if (functionName === 'liquidity') {
          const p = byPool.get(c.target.toLowerCase());
          return p ? ok(p.liquidity) : { success: false, returnData: '0x' as Hex };
        }
        if (functionName === 'balanceOf') {
          const [holder] = args as [Address];
          const p = byPool.get(holder.toLowerCase());
          return p ? ok(p.balance) : ok(0n);
        }
        if (functionName === 'observe') {
          const [secondsAgos] = args as [readonly number[]];
          const p = byPool.get(c.target.toLowerCase());
          if (!p || p.observeRevert) return { success: false, returnData: '0x' as Hex };
          const tick = p.twapTick ?? tickForSqrt(p.sqrtPriceX96);
          const window = BigInt(secondsAgos[0] ?? 300);
          return ok([[0n, tick * window], [0n, 0n]]);
        }
        return { success: false, returnData: '0x' as Hex };
      });
      return encodeFunctionResult({ abi: mcAbi, functionName: 'aggregate3', result: results });
    },
  };

  return { rpc, rpcCalls };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('Robinhood oracle hardening (price.ts)', () => {
  const TTWO = getAddress(quoted.stock.sample);
  const PROXY_CODE = '0x60016002' as Hex;
  const PROXY_HASH = keccak256(PROXY_CODE);
  const BEACON = ROBINHOOD_STOCK_TOKEN.beacon;
  const ttwoUsdg = reading('TTWO', 'USDG', 3000);
  const ttwoUsdgSqrt = BigInt(ttwoUsdg.sqrtPriceX96);
  const ttwoUsdgLiq = BigInt(ttwoUsdg.liquidity);

  it('computes active in-range virtual quote depth accurately for both token0 and token1 orientations', () => {
    // tokenIsToken0 = true (TTWO/USDG, quote is token1 -> L * sqrtP / Q96)
    const ttwoDepth = v3ActiveQuoteDepthUsd(ttwoUsdgLiq, ttwoUsdgSqrt, true, 6, 1);
    expect(ttwoDepth).toBeGreaterThan(3_000_000);
    expect(ttwoDepth).toBeLessThan(4_000_000);
    // 1 wei of active liquidity gives negligible active depth (< $0.001) regardless of balanceOf.
    expect(v3ActiveQuoteDepthUsd(1n, ttwoUsdgSqrt, true, 6, 1)).toBeLessThan(1e-6);

    // tokenIsToken0 = false (NVDA/WETH and NVDA/USDG, quote is token0 -> L * Q96 / sqrtP)
    const nvdaWeth = reading('NVDA', 'WETH', 500);
    const nvdaWethDepth = v3ActiveQuoteDepthUsd(BigInt(nvdaWeth.liquidity), BigInt(nvdaWeth.sqrtPriceX96), false, 18, ETH_USD);
    expect(nvdaWethDepth).toBeGreaterThan(9_000_000);
    expect(nvdaWethDepth).toBeLessThan(12_000_000);

    const nvdaUsdg = reading('NVDA', 'USDG', 500);
    const nvdaUsdgDepth = v3ActiveQuoteDepthUsd(BigInt(nvdaUsdg.liquidity), BigInt(nvdaUsdg.sqrtPriceX96), false, 6, 1);
    expect(nvdaUsdgDepth).toBeGreaterThan(6_000_000);
    expect(nvdaUsdgDepth).toBeLessThan(7_000_000);
  });

  it('computes 5-minute TWAP price matching slot0 for both negative and positive ticks', () => {
    const ttwoTick = tickForSqrt(ttwoUsdgSqrt);
    const ttwoTwap = v3TwapTokenPrice([0n, ttwoTick * 300n], 300, true, 18, 6);
    expect(Math.abs(ttwoTwap - TTWO_USD) / TTWO_USD).toBeLessThan(0.001);

    const nvdaUsdg = reading('NVDA', 'USDG', 500);
    const nvdaSpot = v3TokenPrice(BigInt(nvdaUsdg.sqrtPriceX96), false, 18, 6);
    const nvdaTick = tickForSqrt(BigInt(nvdaUsdg.sqrtPriceX96));
    const nvdaTwap = v3TwapTokenPrice([0n, nvdaTick * 300n], 300, false, 18, 6);
    expect(Math.abs(nvdaTwap - nvdaSpot) / nvdaSpot).toBeLessThan(0.001);
  });

  it('rejects a pool with liquidity=1n and $10,001 raw balanceOf (cannot set a spoofed price or veto a deep real pool)', async () => {
    const spoofPool = getAddress('0x000000000000000000000000000000000000a101');
    const realPool = getAddress(ttwoUsdg.pool);
    // Spoofed 10x price (TTWO is token0: sqrtPrice * sqrt(10) ≈ * 3.162)
    const spoofSqrt = ttwoUsdgSqrt * 3162n / 1000n;

    // 1) Alone: liquidity=1n + $10,001 out-of-range USDG cannot set a price.
    const solo = mockQuoteRpc({
      tokens: {
        [TTWO]: {
          code: PROXY_CODE, beacon: BEACON, symbol: 'TTWO',
          pools: [{ address: spoofPool, quote: 'USDG', fee: 10_000, sqrtPriceX96: spoofSqrt, liquidity: 1n, balance: 10_001n * 10n ** 6n }],
        },
      },
    });
    const qSolo = new QuotePrices({
      ethUsd: { latest: ETH_USD },
      addrs: { weth: addrs.weth, usdg: addrs.usdg, v3Factory, multicall3: addrs.multicall3 },
      stock: { beacon: BEACON, proxyCodeHash: PROXY_HASH },
    });
    qSolo.want(TTWO);
    await qSolo.refresh(solo.rpc);
    expect(qSolo.stockUsd(TTWO)).toBeNull();
    expect(qSolo.ethPer(TTWO)).toBeNull();
    expect(qSolo.refusals.get(TTWO.toLowerCase())?.why).toBe('no pool holds enough');

    // 2) Alongside a deep real pool: liquidity=1n + $100,000 out-of-range USDG at 10x price cannot veto the real pool!
    const pair = mockQuoteRpc({
      tokens: {
        [TTWO]: {
          code: PROXY_CODE, beacon: BEACON, symbol: 'TTWO',
          pools: [
            { address: realPool, quote: 'USDG', fee: 3000, sqrtPriceX96: ttwoUsdgSqrt, liquidity: ttwoUsdgLiq, balance: 200_000n * 10n ** 6n },
            { address: spoofPool, quote: 'USDG', fee: 10_000, sqrtPriceX96: spoofSqrt, liquidity: 1n, balance: 100_000n * 10n ** 6n },
          ],
        },
      },
    });
    const qPair = new QuotePrices({
      ethUsd: { latest: ETH_USD },
      addrs: { weth: addrs.weth, usdg: addrs.usdg, v3Factory, multicall3: addrs.multicall3 },
      stock: { beacon: BEACON, proxyCodeHash: PROXY_HASH },
    });
    qPair.want(TTWO);
    await qPair.refresh(pair.rpc);
    expect(qPair.stockUsd(TTWO)?.pool).toBe(realPool);
    expect(qPair.stockUsd(TTWO)?.usd).toBeCloseTo(TTWO_USD, 4);
  });

  it('rejects a pool whose slot0 diverges >3% from 5-minute observe([300, 0]) TWAP or whose observe reverts', async () => {
    const realPool = getAddress(ttwoUsdg.pool);
    const manipulatedSqrt = ttwoUsdgSqrt * 105n / 100n; // ~+10.25% spot jump
    const normalTick = tickForSqrt(ttwoUsdgSqrt);

    // 1) Spot diverges ~10% from 5-minute TWAP -> rejected
    const diverged = mockQuoteRpc({
      tokens: {
        [TTWO]: {
          code: PROXY_CODE, beacon: BEACON, symbol: 'TTWO',
          pools: [{
            address: realPool, quote: 'USDG', fee: 3000,
            sqrtPriceX96: manipulatedSqrt, twapTick: normalTick,
            liquidity: ttwoUsdgLiq, balance: 200_000n * 10n ** 6n,
          }],
        },
      },
    });
    const qDiv = new QuotePrices({
      ethUsd: { latest: ETH_USD },
      addrs: { weth: addrs.weth, usdg: addrs.usdg, v3Factory, multicall3: addrs.multicall3 },
      stock: { beacon: BEACON, proxyCodeHash: PROXY_HASH },
    });
    qDiv.want(TTWO);
    await qDiv.refresh(diverged.rpc);
    expect(qDiv.stockUsd(TTWO)).toBeNull();
    expect(qDiv.refusals.get(TTWO.toLowerCase())?.why).toBe('slot0 diverges from TWAP');

    // 2) observe([300, 0]) reverts (e.g. uninitialized cardinality=1 pool) -> rejected
    const noTwap = mockQuoteRpc({
      tokens: {
        [TTWO]: {
          code: PROXY_CODE, beacon: BEACON, symbol: 'TTWO',
          pools: [{
            address: realPool, quote: 'USDG', fee: 3000,
            sqrtPriceX96: ttwoUsdgSqrt, observeRevert: true,
            liquidity: ttwoUsdgLiq, balance: 200_000n * 10n ** 6n,
          }],
        },
      },
    });
    const qNoTwap = new QuotePrices({
      ethUsd: { latest: ETH_USD },
      addrs: { weth: addrs.weth, usdg: addrs.usdg, v3Factory, multicall3: addrs.multicall3 },
      stock: { beacon: BEACON, proxyCodeHash: PROXY_HASH },
    });
    qNoTwap.want(TTWO);
    await qNoTwap.refresh(noTwap.rpc);
    expect(qNoTwap.stockUsd(TTWO)).toBeNull();
    expect(qNoTwap.refusals.get(TTWO.toLowerCase())?.why).toBe('pool lacks TWAP');
  });

  it('prevents a shallow $10k pool on another fee tier from vetoing a deep $200k primary pool', async () => {
    // Unit level: $10k secondary at 2x price cannot veto $200k primary; $60k secondary (30% >= 25%) still vetoes.
    const r = (pool: string, usd: number, depthUsd: number) => ({ pool: pool as Address, usd, depthUsd, activeDepthUsd: depthUsd, twapUsd: usd, liquidity: 10n ** 18n });
    expect(pickStockPrice([r('0x1', 218, 200_000), r('0x2', 436, 10_000)], 10_000, 0.03)).toEqual({ usd: 218, pool: '0x1' });
    expect(pickStockPrice([r('0x1', 218, 200_000), r('0x2', 260, 60_000)], 10_000, 0.03)).toEqual({ refused: 'pools disagree' });

    // End-to-end QuotePrices: $10k active+held fee-10000 pool at 2x price cannot DoS $200k primary fee-3000 pool.
    const realPool = getAddress(ttwoUsdg.pool);
    const thinPool = getAddress('0x000000000000000000000000000000000000a202');
    const doubledSqrt = ttwoUsdgSqrt * 1414n / 1000n;
    const { rpc } = mockQuoteRpc({
      tokens: {
        [TTWO]: {
          code: PROXY_CODE, beacon: BEACON, symbol: 'TTWO',
          pools: [
            { address: realPool, quote: 'USDG', fee: 3000, sqrtPriceX96: ttwoUsdgSqrt, liquidity: ttwoUsdgLiq, balance: 200_000n * 10n ** 6n },
            { address: thinPool, quote: 'USDG', fee: 10_000, sqrtPriceX96: doubledSqrt, liquidity: ttwoUsdgLiq, balance: 10_000n * 10n ** 6n },
          ],
        },
      },
    });
    const q = new QuotePrices({
      ethUsd: { latest: ETH_USD },
      addrs: { weth: addrs.weth, usdg: addrs.usdg, v3Factory, multicall3: addrs.multicall3 },
      stock: { beacon: BEACON, proxyCodeHash: PROXY_HASH },
    });
    q.want(TTWO);
    await q.refresh(rpc);
    expect(q.stockUsd(TTWO)?.pool).toBe(realPool);
    expect(q.stockUsd(TTWO)?.usd).toBeCloseTo(TTWO_USD, 4);
  });

  it('rejects an unallowlisted self-deployed BeaconProxy clone pointing at ROBINHOOD_STOCK_TOKEN.beacon', async () => {
    expect(CANONICAL_STOCK_TOKENS.map(a => a.toLowerCase())).toContain(TTWO.toLowerCase());
    const clone = getAddress('0x000000000000000000000000000000000000c10e');
    const clonePool = getAddress('0x000000000000000000000000000000000000c20e');
    const { rpc, rpcCalls } = mockQuoteRpc({
      tokens: {
        [clone]: {
          // Exact matching proxy bytecode hash AND exact ROBINHOOD_STOCK_TOKEN.beacon slot!
          code: PROXY_CODE, beacon: BEACON, symbol: 'TTWO',
          pools: [{ address: clonePool, quote: 'USDG', fee: 3000, sqrtPriceX96: ttwoUsdgSqrt, liquidity: ttwoUsdgLiq, balance: 500_000n * 10n ** 6n }],
        },
      },
    });
    const q = new QuotePrices({
      ethUsd: { latest: ETH_USD },
      addrs: { weth: addrs.weth, usdg: addrs.usdg, v3Factory, multicall3: addrs.multicall3 },
      stock: { beacon: BEACON, proxyCodeHash: PROXY_HASH },
    });
    q.want(clone);
    await q.refresh(rpc);
    expect(q.isRejected(clone)).toBe(true);
    expect(q.asset(clone)).toBeNull();
    expect(q.ethPer(clone)).toBeNull();
    expect(q.stockUsd(clone)).toBeNull();
    // Rejected before any RPC calls are wasted on the unallowlisted address.
    expect(rpcCalls).toEqual([]);

    // Defense in depth: even if explicitly allowlisted, a wrong proxyCodeHash is still rejected.
    const badCode = getAddress('0x000000000000000000000000000000000000badd');
    const bad = mockQuoteRpc({
      tokens: {
        [badCode]: { code: '0x6003' as Hex, beacon: BEACON, symbol: 'FAKE', pools: [] },
      },
    });
    const qCustom = new QuotePrices({
      ethUsd: { latest: ETH_USD },
      addrs: { weth: addrs.weth, usdg: addrs.usdg, v3Factory, multicall3: addrs.multicall3 },
      stock: { beacon: BEACON, proxyCodeHash: PROXY_HASH },
      stockAllowlist: [badCode],
    });
    qCustom.want(badCode);
    await qCustom.refresh(bad.rpc);
    expect(qCustom.isRejected(badCode)).toBe(true);
    expect(qCustom.asset(badCode)).toBeNull();
  });
});

describe('Robinhood missing() graduate history bounds (index.ts)', () => {
  const token = getAddress(ponsGrad.token);
  const launchLog = ponsGrad.launch as RawLog;
  const baseInit = ponsGrad.initialize as RawLog;
  const launchBlock = BigInt(launchLog.blockNumber);
  const hex = (n: bigint) => `0x${n.toString(16)}` as Hex;

  const stubTracker = (): TrackerCore => ({
    coin: () => undefined,
    coinByPool: () => undefined,
    launch: () => true,
    link: () => {},
    trade: () => {},
    graduate: () => {},
    openMcapHype: 0,
  });

  const makeTransfer = (block: bigint, i: number): RawLog => ({
    address: token,
    topics: [
      TRANSFER_TOPIC as Hex,
      `0x${'0'.repeat(24)}0000000000000000000000000000000000001111` as Hex,
      `0x${'0'.repeat(24)}0000000000000000000000000000000000002222` as Hex,
    ],
    data: `0x${(10n ** 18n).toString(16).padStart(64, '0')}` as Hex,
    blockNumber: hex(block),
    transactionHash: `0x${BigInt(i + 1).toString(16).padStart(64, '0')}` as Hex,
    logIndex: hex(BigInt(i)),
  });

  it('aborts cleanly when a graduating coin transfer history exceeds the log limit without buffering unbounded logs or re-queuing', async () => {
    expect(MISSING_COIN_LOG_LIMIT).toBeLessThanOrEqual(ACTIVE_COIN_LOG_LIMIT);
    // 6 pages (600,000 blocks) between launch and graduation; 200 transfers per page = 1,200 total > coin limit 500.
    const gradBlock = launchBlock + 550_000n;
    const initLog: RawLog = { ...baseInit, blockNumber: hex(gradBlock) };
    const chain = robinhoodChain(registry, { historyLogs: { coin: 500 } });
    chain.apply(initLog, 1_700_000_000, stubTracker());

    let transferPagesFetched = 0;
    let swapPagesFetched = 0;
    let totalRpcCalls = 0;
    const rpc: Rpc = {
      async request({ method, params }) {
        totalRpcCalls++;
        if (method === 'eth_getCode') {
          const [, blk] = params as [Address, Hex];
          return BigInt(blk) >= launchBlock ? '0x6080' : '0x';
        }
        if (method !== 'eth_getLogs') throw new Error(`unexpected ${method}`);
        const [filter] = params as [{ address?: Address; topics: (Hex | Hex[] | null)[]; fromBlock: Hex; toBlock: Hex }];
        const a = BigInt(filter.fromBlock);
        const b = BigInt(filter.toBlock);
        const topic0 = filter.topics[0];
        if (topic0 === TOKEN_LAUNCHED_TOPIC) return a <= launchBlock && launchBlock <= b ? [launchLog] : [];
        if (topic0 === TRANSFER_TOPIC && filter.address?.toLowerCase() === token.toLowerCase()) {
          transferPagesFetched++;
          return Array.from({ length: 200 }, (_, i) => makeTransfer(a + BigInt(i), transferPagesFetched * 1000 + i));
        }
        if (topic0 === SWAP_TOPIC) {
          swapPagesFetched++;
          return [];
        }
        return [];
      },
    };

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logs = await chain.missing!(rpc, gradBlock, () => false);
    expect(logs).toEqual([]);
    // Must stop immediately on page 3 (2 + 600 > 500) rather than fetching all 6 transfer pages or any swap pages.
    expect(transferPagesFetched).toBe(3);
    expect(swapPagesFetched).toBe(0);
    expect(logSpy.mock.calls.some(c => String(c[0]).includes('missing_graduate_skipped'))).toBe(true);

    // Must NOT be re-queued on the next tick (and re-seeing the graduation also stays skipped).
    const callsBefore = totalRpcCalls;
    chain.apply(initLog, 1_700_000_010, stubTracker());
    expect(await chain.missing!(rpc, gradBlock + 10n, () => false)).toEqual([]);
    expect(totalRpcCalls).toBe(callsBefore);
  });

  it('refuses an ancient graduate exceeding MISSING_MAX_PAGES before reading any transfer or swap pages', async () => {
    const gradBlock = launchBlock + BigInt(MISSING_MAX_PAGES + 10) * 100_000n;
    const initLog: RawLog = { ...baseInit, blockNumber: hex(gradBlock) };
    const chain = robinhoodChain(registry);
    chain.apply(initLog, 1_700_000_000, stubTracker());

    let transferCalls = 0;
    let swapCalls = 0;
    const rpc: Rpc = {
      async request({ method, params }) {
        if (method === 'eth_getCode') {
          const [, blk] = params as [Address, Hex];
          return BigInt(blk) >= launchBlock ? '0x6080' : '0x';
        }
        if (method !== 'eth_getLogs') throw new Error(`unexpected ${method}`);
        const [filter] = params as [{ address?: Address; topics: (Hex | Hex[] | null)[]; fromBlock: Hex; toBlock: Hex }];
        const a = BigInt(filter.fromBlock);
        const b = BigInt(filter.toBlock);
        if (filter.topics[0] === TOKEN_LAUNCHED_TOPIC) return a <= launchBlock && launchBlock <= b ? [launchLog] : [];
        if (filter.topics[0] === TRANSFER_TOPIC) { transferCalls++; return []; }
        if (filter.topics[0] === SWAP_TOPIC) { swapCalls++; return []; }
        return [];
      },
    };

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logs = await chain.missing!(rpc, gradBlock, () => false);
    expect(logs).toEqual([]);
    expect(transferCalls).toBe(0);
    expect(swapCalls).toBe(0);
    expect(logSpy.mock.calls.some(c => String(c[0]).includes('too many pages'))).toBe(true);
  });

  it('still fetches a normal bounded missing graduate and caps coins processed per tick', async () => {
    const gradBlock = BigInt(baseInit.blockNumber);
    const chain = robinhoodChain(registry);
    chain.apply(baseInit, 1_700_000_000, stubTracker());

    // Queue extra synthetic graduations to verify per-tick coin cap (MISSING_MAX_COINS_PER_TICK).
    const makeInitFor = (addrHex: Address): RawLog => ({
      ...baseInit,
      topics: [baseInit.topics[0]!, v4PoolId(ponsPoolKey(addrHex, addrs.hook)), baseInit.topics[2]!, `0x${addrHex.slice(2).padStart(64, '0')}` as Hex],
    });
    for (let i = 1; i <= MISSING_MAX_COINS_PER_TICK + 1; i++) {
      chain.apply(makeInitFor(`0x${(0xdef000 + i).toString(16).padStart(40, '0')}` as Address), 1_700_000_000, stubTracker());
    }

    const queriedTokens = new Set<string>();
    const sampleTransfers = [makeTransfer(launchBlock + 10n, 1), makeTransfer(launchBlock + 20n, 2)];
    const rpc: Rpc = {
      async request({ method, params }) {
        if (method === 'eth_getCode') return '0x';
        if (method !== 'eth_getLogs') throw new Error(`unexpected ${method}`);
        const [filter] = params as [{ address?: Address; topics: (Hex | Hex[] | null)[]; fromBlock: Hex; toBlock: Hex }];
        if (filter.topics[0] === TOKEN_LAUNCHED_TOPIC) {
          const tok = `0x${String(filter.topics[1]).slice(26)}`.toLowerCase();
          queriedTokens.add(tok);
          return tok === token.toLowerCase() ? [launchLog] : [];
        }
        if (filter.topics[0] === TRANSFER_TOPIC && filter.address?.toLowerCase() === token.toLowerCase()) return sampleTransfers;
        return [];
      },
    };

    vi.spyOn(console, 'log').mockImplementation(() => {});
    const logs = await chain.missing!(rpc, gradBlock, () => false);
    // Normal graduate succeeded and returned launch + init + its transfers.
    expect(logs).toContain(launchLog);
    expect(logs).toContain(baseInit);
    expect(logs.filter(l => l.topics[0] === TRANSFER_TOPIC)).toHaveLength(2);
    // At most MISSING_MAX_COINS_PER_TICK coins were queried in this single tick.
    expect(queriedTokens.size).toBe(MISSING_MAX_COINS_PER_TICK);
  });
});
