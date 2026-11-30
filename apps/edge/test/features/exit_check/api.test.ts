import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getAddress, keccak256, parseAbi, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { balanceKey, loadRegistry, v4PoolId, type V4PoolKey } from '@eko/chain';
import { LONGXYZ, PANGEA, robinhoodAddresses, robinhoodChain, type QuotePrices, type RobinhoodCoinState, type RobinhoodProbed } from '../../../src/chains/robinhood/index.js';
import { ponsPoolKey } from '../../../src/chains/robinhood/trade.js';
import { Tracker, type CoinState, type Rpc } from '../../../src/tracker.js';
import { Edge } from '../../../src/service.js';
import { buildServer } from '../../../src/server.js';
import { loadFeatures, type FeatureContext } from '../../../src/features/index.js';
import exitCheck, { RATE_PER_MIN, setup, type ExitReply } from '../../../src/features/exit_check/index.js';
import { DEBIT_REVERT, DUST, holdingKey, type CoinSlot } from '../../../src/features/exit_check/exit.js';

const registry = loadRegistry(), addrs = robinhoodAddresses(registry);
const A = (n: number) => getAddress(`0x${keccak256(toHex(`exit-check-${n}`)).slice(26)}`);
const ETH_USD = 3000, HEAD = 9_000_000n, NOW = 1_800_000_000;
const SLOT0 = { layout: 'solidity', slot: 0 } as const;
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const multicall = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)']);
const probeOut = [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }, { type: 'bool' }, { type: 'bytes' }] as const;
const big = (whole: number, decimals = 18) => BigInt(Math.round(whole * 1e6)) * 10n ** BigInt(decimals) / 1_000_000n;

/** A constant-product pool for a coin: its quote and token reserves (whole units), its fee on each side, and a sell rule. */
interface Pool { quote: number; tokens: number; fee: number; quoteToken?: Address; quoteDecimals?: number;
  /** Sells revert above this many tokens (a honeypot: 0). */ revertAbove?: number;
  /** Sells above this many tokens stop part way (the probe's own "debit" check). */ capacity?: number;
  /** Where the coin keeps balances (default: a Solidity mapping at slot 0). */ layout?: 'solady';
  /** The liquidity was taken out: buys and sells find nothing, the quoter reverts. */ pulled?: boolean }

/**
 * The chain as the exit check reads it: balanceOf (storage overrides read like a Solidity mapping at slot 0) and the
 * probe's one eth_call, answered from the pool's reserves: a buy of the dust, then a sell of everything the probe holds.
 * Any method other than eth_call fails the test: the check must never send or sign anything.
 */
function chainRpc(pools: Map<string, Pool>, wallets: Map<string, bigint>) {
  const calls: { method: string; params: readonly unknown[] }[] = [];
  const slotOf = (token: string): CoinSlot => pools.get(token.toLowerCase())?.layout === 'solady' ? { layout: 'solady' } : SLOT0;
  const rpc: Rpc = {
    async request({ method, params }) {
      calls.push({ method, params });
      if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
      const [call, , overrides = {}] = params as [{ to: Address; data: Hex }, string, Record<string, { code?: Hex; balance?: Hex; stateDiff?: Record<string, Hex> }>];
      if (call.data.startsWith('0x70a08231')) {
        const holder = decodeFunctionData({ abi: erc20, data: call.data }).args[0];
        const set = overrides[call.to]?.stateDiff?.[holdingKey(slotOf(call.to), holder)];
        const value = set !== undefined ? BigInt(set) : wallets.get(`${call.to.toLowerCase()}:${holder.toLowerCase()}`) ?? 0n;
        return encodeAbiParameters([{ type: 'uint256' }], [value]);
      }
      if (call.to.toLowerCase() === addrs.multicall3.toLowerCase()) {
        // The pool read after a failed buy: PoolManager.extsload (its liquidity) and the V4Quoter's sell quote.
        const [calls] = decodeFunctionData({ abi: multicall, data: call.data }).args;
        const pool = [...pools.values()].find(p => p.pulled);
        return encodeFunctionResult({ abi: multicall, functionName: 'aggregate3', result: calls.map(c => c.target.toLowerCase() === addrs.poolManager.toLowerCase()
          ? { success: true, returnData: toHex(pool?.pulled ? 0n : 10n ** 18n, { size: 32 }) } : { success: !pool?.pulled, returnData: pool?.pulled ? '0x' : encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, 1n]) }) });
      }
      const probe = call.to, own = overrides[probe];
      if (!own?.code) throw new Error('unexpected call');
      const coin = Object.keys(overrides).find(k => pools.has(k.toLowerCase()))!, pool = pools.get(coin.toLowerCase())!;
      const held = BigInt(overrides[coin]!.stateDiff![holdingKey(slotOf(coin), probe)]!);
      const qd = pool.quoteDecimals ?? 18;
      if (pool.pulled) return encodeAbiParameters(probeOut, [0n, 0n, 0n, 0n, false, false, '0x08c379a0']);
      const dust = pool.quoteToken ? BigInt(Object.values(overrides[pool.quoteToken]!.stateDiff!)[0]!) / 2n : BigInt(own.balance!) - 10n ** 18n;
      // Buy the dust, then sell all the probe holds, from the moved reserves.
      const dustIn = Number(dust) / 10 ** qd * (1 - pool.fee), bought = pool.tokens * dustIn / (pool.quote + dustIn);
      const rq = pool.quote + dustIn, rt = pool.tokens - bought, sold = Number(held) / 1e18 + bought;
      const out = rq * sold * (1 - pool.fee) / (rt + sold * (1 - pool.fee));
      const partial = pool.capacity !== undefined && sold > pool.capacity;
      const sellOk = (pool.revertAbove === undefined || sold <= pool.revertAbove) && !partial;
      const tokens = held + BigInt(Math.floor(bought * 1e18)), returned = sellOk ? BigInt(Math.round(out * 10 ** qd)) : 0n;
      return encodeAbiParameters(probeOut, [tokens, returned, returned, dust, true, sellOk, sellOk ? '0x' : partial ? DEBIT_REVERT : '0x08c379a0']);
    },
  };
  return { rpc, calls };
}

const tx = (n: number) => keccak256(toHex(`tx-${n}`));
/** A coin as the tracker holds it, priced by its pool's last trade. */
function coinState(token: Address, launchpad: RobinhoodCoinState['launchpad'], key: V4PoolKey | null, pool: Pool, extra: Partial<RobinhoodCoinState> = {}): RobinhoodCoinState {
  const ethPer = pool.quoteToken ? 1 / ETH_USD : 1;
  return { token, launchpad, key, poolId: key ? v4PoolId(key) : `0x${'0'.repeat(64)}`, manager: addrs.poolManager, symbol: 'MAPLE', name: 'Maple Run', decimals: 18,
    supply: 10n ** 27n, graduated: launchpad === 'pons' && !!key, quote: pool.quoteToken ?? zeroAddress, flipped: false, flows: [], ts: NOW - 3600, block: 1, tx: tx(0),
    trades: [{ ts: NOW - 60, block: 2, tx: tx(1), sender: A(99), side: 'buy', hype: 0.1, tokens: 1, priceHype: pool.quote / pool.tokens * ethPer }], ...extra } as unknown as RobinhoodCoinState;
}
const probed = (key: V4PoolKey | null, pons: RobinhoodProbed['pons'] = null) =>
  ({ block: Number(HEAD), at: new Date(NOW * 1000).toISOString(), name: 'Maple Run', symbol: 'MAPLE', key, config: null, currentBuyFeePips: null, probe: null, probeUsd: 1000, tips: {}, pons, lock: null }) as RobinhoodProbed;

const USDG_ETH = 1 / ETH_USD;
function rig(pools: Record<string, Pool>, wallets: Record<string, bigint> = {}) {
  const fake = chainRpc(new Map(Object.entries(pools).map(([k, v]) => [k.toLowerCase(), v])), new Map(Object.entries(wallets).map(([k, v]) => [k.toLowerCase(), v])));
  const quotes = { ethPer: (q: string) => q.toLowerCase() === addrs.usdg.toLowerCase() ? USDG_ETH : null, asset: () => null, want: () => {}, isRejected: () => false, refresh: async () => {} } as unknown as QuotePrices;
  const chain = robinhoodChain(registry, { moreLaunchpads: true, quotes });
  const tracker = new Tracker(fake.rpc, chain);
  tracker.head = HEAD;
  const edge = new Edge(tracker, fake.rpc, chain, { latest: ETH_USD, get: async () => ETH_USD }, { now: () => NOW * 1000 });
  let random = 0;
  const app = buildServer(edge, { rpc: fake.rpc, features: [{ flag: 'exit_check', register: (ctx: FeatureContext) => { setup(ctx, { now: () => NOW * 1000, random: (n) => new Uint8Array(n).fill(++random % 250 + 1) }); } }] });
  const add = (c: RobinhoodCoinState, p?: RobinhoodProbed) => { tracker.coins.set(c.token.toLowerCase(), c as unknown as CoinState); if (p) edge.probes.set(c.token.toLowerCase(), p); return c; };
  const ask = async (coin: Address, query: string, ip = '10.0.0.1') => app.inject({ url: `/v2/coins/${coin}/exit-check?${query}`, remoteAddress: ip });
  return { app, edge, add, ask, calls: fake.calls };
}

describe('GET /v2/coins/:address/exit-check (exit_check)', () => {
  it('is a feature folder the edge loads only while its flag is on', async () => {
    expect((await loadFeatures(new Set())).map(f => f.flag)).not.toContain('exit_check');
    expect((await loadFeatures(new Set(['exit_check']))).map(f => f.flag)).toContain('exit_check');
    expect(typeof exitCheck.register).toBe('function');
  });

  it('sells the trader\'s own amount from the probe holding it: out, price impact against a small sell, fees and the total', async () => {
    const token = A(1), key = ponsPoolKey(token, addrs.hook);
    // 20 ETH against 100M tokens: 1 token = 2e-7 ETH; 1% fee each side (the Pons hook's cut, here in the pool).
    const pool: Pool = { quote: 20, tokens: 100_000_000, fee: 0.01 };
    const { add, ask, calls } = rig({ [token]: pool });
    add(coinState(token, 'pons', key, pool), probed(key));

    const small = (await ask(token, 'amount=50000')).json() as ExitReply, large = (await ask(token, 'amount=10000000')).json() as ExitReply;
    for (const r of [small, large]) {
      expect(r).toMatchObject({ version: 1, coin: token, status: 'sellable', quote: { symbol: 'ETH', kind: 'ETH' }, block: Number(HEAD), symbol: { text: 'MAPLE' } });
      // Fees: the 1% the pool takes on the small reference sell (the dust buy nudges it a hair).
      expect(r.feesPct).toBeGreaterThan(0.9); expect(r.feesPct).toBeLessThan(1.2);
    }
    expect(large.amount).toBe('10000000');
    // 10M tokens worth 2 ETH at the price shown; a constant-product sell of 10% of the pool returns about 1.80 ETH.
    expect(large.atPrice).toEqual({ quote: 2, usd: 6000 });
    const expected = 20 * 10_000_000 * 0.99 / (100_000_000 + 10_000_000 * 0.99);
    expect(large.out!.quote).toBeCloseTo(expected, 2);
    expect(large.out!.usd).toBeCloseTo(expected * ETH_USD, -1);
    expect(large.priceImpactPct).toBeGreaterThan(8); expect(large.priceImpactPct).toBeLessThan(10);
    expect(small.priceImpactPct).toBeLessThan(0.1);
    expect(large.totalPct).toBeCloseTo(100 * (1 - expected / 2), 0);

    // Read-only: only eth_call, each probe call holding exactly the amount (plus nothing else) in the coin's balance slot.
    expect(new Set(calls.map(c => c.method))).toEqual(new Set(['eth_call']));
    const probeCalls = calls.filter(c => (c.params[2] as Record<string, { code?: Hex }> | undefined)?.[(c.params[0] as { to: string }).to]?.code);
    expect(probeCalls.length).toBe(4);
    const held = probeCalls.map(c => { const [call, , o] = c.params as [{ to: Address }, string, Record<string, { stateDiff: Record<string, Hex> }>]; return BigInt(o[token]!.stateDiff[balanceKey(SLOT0, call.to)]!); });
    expect(held).toContain(10_000_000n * 10n ** 18n);
    expect(held).toContain(50_000n * 10n ** 18n);
    // The dust buy is 0.1% of the position's value, at least $0.10.
    const dust = probeCalls.map(c => BigInt((c.params[2] as Record<string, { balance?: Hex }>)[(c.params[0] as { to: string }).to]!.balance!) - 10n ** 18n);
    expect(Number(dust[0]) / 1e18 * ETH_USD).toBeGreaterThanOrEqual(DUST.minUsd * 0.99);
    expect(Math.max(...dust.map(d => Number(d) / 1e18 * ETH_USD))).toBeLessThanOrEqual(DUST.maxUsd);
  });

  it('sells a share of what a connected wallet holds, and says plainly when it holds none', async () => {
    const token = A(2), key = ponsPoolKey(token, addrs.hook), wallet = A(50), empty = A(51);
    const pool: Pool = { quote: 20, tokens: 100_000_000, fee: 0.01 };
    const { add, ask } = rig({ [token]: pool }, { [`${token}:${wallet}`]: 4_000_000n * 10n ** 18n });
    add(coinState(token, 'pons', key, pool), probed(key));
    const half = (await ask(token, `wallet=${wallet.toLowerCase()}&pct=50`)).json() as ExitReply;
    expect(half).toMatchObject({ status: 'sellable', amount: '2000000', holding: { wallet, balance: '4000000', pct: 50 } });
    const none = (await ask(token, `wallet=${empty}&pct=100`)).json() as ExitReply;
    expect(none).toMatchObject({ status: 'not_checked', reason: 'not_held', message: 'This wallet holds none of this coin.', holding: { balance: '0' } });
  });

  it('says a coin cannot be sold when the sell reverts, and whether a small sell went through', async () => {
    const honey = A(3), capped = A(4), pool: Pool = { quote: 20, tokens: 100_000_000, fee: 0.01 };
    const { add, ask } = rig({ [honey]: { ...pool, revertAbove: 0 }, [capped]: { ...pool, revertAbove: 1_000_000 } });
    add(coinState(honey, 'pons', ponsPoolKey(honey, addrs.hook), pool), probed(ponsPoolKey(honey, addrs.hook)));
    add(coinState(capped, 'pons', ponsPoolKey(capped, addrs.hook), pool), probed(ponsPoolKey(capped, addrs.hook)));
    expect((await ask(honey, 'amount=5000000')).json()).toMatchObject({ status: 'cannot_sell', why: 'reverted', smallerSells: false, message: 'This coin cannot be sold: the simulated sell reverted.' });
    const r = (await ask(capped, 'amount=5000000')).json() as ExitReply;
    expect(r).toMatchObject({ status: 'cannot_sell', smallerSells: true });
    expect(r.out).toBeUndefined();
  });

  it('does not check a pool with an unreviewed hook, a coin without a route, or one not checked yet, and never guesses', async () => {
    const pangea = A(5), bare = A(6), fresh = A(7), pool: Pool = { quote: 20, tokens: 100_000_000, fee: 0.01 };
    const { add, ask, calls } = rig({ [pangea]: pool, [bare]: pool, [fresh]: pool });
    const pangeaKey: V4PoolKey = { currency0: zeroAddress, currency1: pangea, fee: 10_000, tickSpacing: 200, hooks: PANGEA.hook };
    add(coinState(pangea, 'pangea', pangeaKey, pool), probed(pangeaKey));
    add(coinState(bare, 'longxyz', null, pool));
    add(coinState(fresh, 'pons', ponsPoolKey(fresh, addrs.hook), pool));
    const r = (await ask(pangea, 'amount=1000')).json() as ExitReply;
    expect(r).toMatchObject({ status: 'not_checked', reason: 'unreviewed_hook' });
    expect(r.message).toMatch(/hook EKO has not reviewed/);
    expect((await ask(bare, 'amount=1000')).json()).toMatchObject({ status: 'not_checked', reason: 'no_route' });
    expect((await ask(fresh, 'amount=1000')).json()).toMatchObject({ status: 'not_checked', reason: 'pending' });
    expect(calls).toHaveLength(0);
  });

  it('sells on a Pons curve before graduation, and on a reviewed long.xyz pool quoted in USDG, in the pool\'s quote', async () => {
    const curveCoin = A(8), long = A(9), curve = A(80);
    const curvePool: Pool = { quote: 2, tokens: 600_000_000, fee: 0.01 }, usdgPool: Pool = { quote: 9_000, tokens: 400_000_000, fee: 0.012, quoteToken: addrs.usdg, quoteDecimals: 6 };
    const { add, ask } = rig({ [curveCoin]: curvePool, [long]: usdgPool });
    add(coinState(curveCoin, 'pons', null, curvePool, { curve: { address: curve, graduationThreshold: 10n ** 19n, realQuoteReserve: 0n, realTokenReserve: 0n } as never }),
      probed(null, { curve, feePct: 1, creatorTaxPct: 0, antiSnipe: null, tokenCodeHash: '0x', realQuoteReserve: 0n, realTokenReserve: 0n, graduated: false, readyToGraduate: false }));
    const curveReply = (await ask(curveCoin, 'amount=3000000')).json() as ExitReply;
    expect(curveReply).toMatchObject({ status: 'sellable', quote: { symbol: 'ETH' } });

    const [c0, c1] = BigInt(long) < BigInt(addrs.usdg) ? [long, addrs.usdg] : [addrs.usdg, long];
    const longKey: V4PoolKey = { currency0: c0, currency1: c1, fee: 0x800000, tickSpacing: 200, hooks: LONGXYZ.hook };
    add(coinState(long, 'longxyz', longKey, usdgPool, { quoteConverted: { kind: 'USDG', symbol: 'USDG', decimals: 6 }, longModule: LONGXYZ.reviewedModules[0] }), probed(longKey));
    const r = (await ask(long, 'amount=4000000')).json() as ExitReply;
    // 4M tokens at 9,000 USDG / 400M = 90 USDG at the price shown; the sell returns a little less.
    expect(r).toMatchObject({ status: 'sellable', quote: { symbol: 'USDG', kind: 'USDG' } });
    expect(r.atPrice!.quote).toBeCloseTo(90, 3);
    expect(r.atPrice!.usd).toBeCloseTo(90, 1);
    expect(r.out!.quote).toBeGreaterThan(87); expect(r.out!.quote).toBeLessThan(89);
    expect(r.out!.usd).toBeCloseTo(r.out!.quote, 1);
  });

  it('says a coin cannot be sold when its pool has no liquidity left, from the pool itself, not from a failed buy alone', async () => {
    // Unbranded-launcher pools whose creator took the launch position out (2026-11-20): the probe's buy finds nothing.
    const pulled = A(20), pool: Pool = { quote: 2, tokens: 100_000_000, fee: 0.016, pulled: true };
    const key: V4PoolKey = { currency0: zeroAddress, currency1: pulled, fee: 1600, tickSpacing: 200, hooks: zeroAddress };
    const { add, ask, calls } = rig({ [pulled]: pool });
    add(coinState(pulled, 'unbranded', key, pool), probed(key));
    const r = (await ask(pulled, 'amount=1000000')).json() as ExitReply;
    expect(r).toMatchObject({ status: 'cannot_sell', why: 'no_liquidity', smallerSells: false, message: 'This coin cannot be sold: its pool has no liquidity left, so a sell returns nothing.' });
    expect(calls.some(c => (c.params[0] as { to: string }).to.toLowerCase() === addrs.multicall3.toLowerCase())).toBe(true);
  });

  it('holds a long.xyz coin through its Solady balance slot, and says when the pool cannot take the whole amount', async () => {
    // Doppler DERC20s keep balances the Solady way; a Doppler curve holds only what buyers paid in.
    const long = A(21), pool: Pool = { quote: 9_000, tokens: 400_000_000, fee: 0.012, quoteToken: addrs.usdg, quoteDecimals: 6, layout: 'solady', capacity: 5_000_000 };
    const { add, ask, calls } = rig({ [long]: pool });
    const [c0, c1] = BigInt(long) < BigInt(addrs.usdg) ? [long, addrs.usdg] : [addrs.usdg, long];
    const key: V4PoolKey = { currency0: c0, currency1: c1, fee: 0x800000, tickSpacing: 200, hooks: LONGXYZ.hook };
    add(coinState(long, 'longxyz', key, pool, { quoteConverted: { kind: 'USDG', symbol: 'USDG', decimals: 6 }, longModule: LONGXYZ.reviewedModules[0] }), probed(key));
    const ok = (await ask(long, 'amount=1000000')).json() as ExitReply;
    expect(ok).toMatchObject({ status: 'sellable', quote: { symbol: 'USDG' } });
    // Found with one call, not a forty-one-call mapping search.
    const lookups = calls.filter(c => (c.params[0] as { to: string; data: string }).to.toLowerCase() === long.toLowerCase());
    expect(lookups).toHaveLength(1);
    const over = (await ask(long, 'amount=8000000')).json() as ExitReply;
    expect(over).toMatchObject({ status: 'cannot_sell', why: 'pool_limit', smallerSells: true });
    expect(over.message).toMatch(/more than the pool can take/);
  });

  it('names the coin as the radar does: from its check when the tracker has not read the symbol', async () => {
    const token = A(22), key = ponsPoolKey(token, addrs.hook), pool: Pool = { quote: 20, tokens: 100_000_000, fee: 0.01 };
    const { add, ask } = rig({ [token]: pool });
    add(coinState(token, 'pons', key, pool, { symbol: null, name: null }), { ...probed(key), symbol: 'CEDAR' });
    expect(((await ask(token, 'amount=1000')).json() as ExitReply).symbol.text).toBe('CEDAR');
  });

  it('answers identical asks from one simulation for a few seconds, and limits each client', async () => {
    const token = A(10), key = ponsPoolKey(token, addrs.hook), pool: Pool = { quote: 20, tokens: 100_000_000, fee: 0.01 };
    const { add, ask, calls } = rig({ [token]: pool });
    add(coinState(token, 'pons', key, pool), probed(key));
    await ask(token, 'amount=1000000');
    const after = calls.length;
    expect((await ask(token, 'amount=1000000', '10.0.0.2')).json()).toMatchObject({ status: 'sellable' });
    expect(calls.length).toBe(after);
    await ask(token, 'amount=1000001', '10.0.0.2');
    expect(calls.length).toBeGreaterThan(after);
    for (let i = 1; i < RATE_PER_MIN; i++) expect((await ask(token, 'amount=1000000')).statusCode).toBe(200);
    expect((await ask(token, 'amount=1000000')).statusCode).toBe(429);
    expect((await ask(token, 'amount=1000000', '10.0.0.3')).statusCode).toBe(200);
  });

  it('refuses unclear amounts and coins EKO does not follow', async () => {
    const token = A(11), key = ponsPoolKey(token, addrs.hook), pool: Pool = { quote: 20, tokens: 100_000_000, fee: 0.01 };
    const { add, ask } = rig({ [token]: pool });
    add(coinState(token, 'pons', key, pool), probed(key));
    for (const q of ['amount=', 'amount=-5', 'amount=1e9', 'amount=0', 'amount=2000000000', `amount=5&wallet=${A(50)}&pct=10`, `wallet=${A(50)}&pct=0`, `wallet=${A(50)}&pct=101`, 'wallet=nope&pct=5', 'pct=50']) {
      expect((await ask(token, q)).statusCode, q).toBe(400);
    }
    expect((await ask(A(12), 'amount=5')).statusCode).toBe(404);
    expect((await ask('0x123' as Address, 'amount=5')).statusCode).toBe(400);
  });
});
