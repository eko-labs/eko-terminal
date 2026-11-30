import { randomBytes } from 'node:crypto';
import { concat, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, pad, parseAbi, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { balanceKey, balanceSlot, rpcStopReason, runSellProbe, v4PoolId, type BalanceSlot, type SellProbe, type SellRoute, type SellRpc } from '@eko/chain';
import type { RobinhoodAddresses, RobinhoodCoinState, RobinhoodProbed } from '../../chains/robinhood/index.js';

/**
 * Exit check (flag exit_check): what selling a trader's own amount of a coin returns right now, from the live sell
 * check's probe (packages/chain/src/simulation/sell-check.ts) inside one `eth_call` at the tracker's head. Only state
 * overrides are used: nothing is signed, sent or written on chain.
 *
 * How the sell leg gets the trader's size. The probe contracts always buy first and then sell everything they hold
 * (`balanceOf(probe)` after the buy). Two ways to make that sell the trader's amount:
 * - Size the buy so the probe ends up holding the amount. Unsound for an exit: that buy pushes the price up by about
 *   as much as the sell then pushes it down, so the sell starts from a price the trader will never see and the result
 *   hides most of the price impact (a round trip measures fees, not depth). It can also graduate a curve on the way.
 * - Override the coin's balance storage so the probe already holds the amount (chosen). Pool, curve and token state
 *   stay real; only the probe's own balance is set, exactly as the token-quoted probe already sets its quote balance.
 *   The probe still makes its buy, but a tiny one (DUST: 0.1% of the position's value, between about $0.10 and $10),
 *   so the sell starts within a hair of the real price. The sell then covers the amount plus those few bought tokens,
 *   and what it returns is scaled back to the trader's amount (`returned × amount / sold`).
 * A second, small sell (about $1) at the same block is the reference for price impact: the same route, fees and taxes,
 * without the size. Its shortfall against the price EKO shows is the fees and taxes a sell pays now.
 *
 * When the dust buy itself fails on a v4 pool, the pool is read directly (one Multicall3 eth_call): its liquidity at the
 * current price, and the V4Quoter's quote for selling the amount. A pool with no liquidity left whose quote reverts or
 * pays nothing cannot be sold into (measured 2026-11-20: unbranded-launcher pools whose creator took the launch
 * position out); anything else stays not checked.
 *
 * A sell the probe's own check stops with "debit" did not use up its whole input: the pool ran out of liquidity at the
 * price limit, so a sell that size would stop part way (measured 2026-11-20 on long.xyz pools quoted in ANT and SPCX:
 * a Doppler curve has no quote below its launch price beyond what buyers paid in). That is said as such, not as a
 * coin that reverts on every sell.
 */

/** Why a sell was not checked. Each one is said plainly; none is guessed past. */
export type NotChecked = 'not_robinhood' | 'pending' | 'unreviewed_hook' | 'no_route' | 'no_price' | 'balance_unknown' | 'not_held' | 'sim_failed';
export const NOT_CHECKED: Record<NotChecked, string> = {
  not_robinhood: 'Exit checks run on Robinhood Chain only.',
  pending: 'EKO is still checking this coin. Try again in a minute.',
  unreviewed_hook: 'Not checked: this coin\'s pool runs a hook EKO has not reviewed, so a simulated sell could differ from a real one.',
  no_route: 'Not checked: EKO has no sell route for this coin right now.',
  no_price: 'Not checked: this coin has no price yet.',
  balance_unknown: 'Not checked: EKO cannot simulate holding this coin.',
  not_held: 'This wallet holds none of this coin.',
  sim_failed: 'Not checked: the simulation could not run right now. Try again in a minute.',
};

/** The pool's quote: what a sell pays out, and its price in ETH per whole unit. */
export interface ExitQuote { token: Address | null; symbol: string; kind: 'ETH' | 'USDG' | 'stock_token'; decimals: number; ethPer: number }
export type ExitPlan = { route: SellRoute; quote: ExitQuote } | { notChecked: NotChecked };

/** Where tokens keep balances, found once per token (null: no layout found); a failed search is not kept. */
export type SlotCache = Map<string, BalanceSlot | null>;

/**
 * Where the coin keeps balances: a layout balanceSlot() finds, or Solady's ERC20, which long.xyz's Doppler DERC20s use
 * (their implementation hashes the holder with the seed 0x87a211a2: keccak256(holder . 8 zero bytes . seed), read
 * from the bytecode 2026-11-20). balanceSlot() tries mapping slots only, so it never finds Solady's.
 */
export type CoinSlot = BalanceSlot | { layout: 'solady' };
export type CoinSlotCache = Map<string, CoinSlot | null>;
export const SOLADY_BALANCE_SEED = '0x87a211a2' as const;
export function holdingKey(slot: CoinSlot, holder: Address): Hex {
  return slot.layout === 'solady' ? keccak256(concat([holder, '0x0000000000000000', SOLADY_BALANCE_SEED])) : balanceKey(slot, holder);
}
const balanceOfAbi = parseAbi(['function balanceOf(address) view returns (uint256)']);
export async function coinSlotOf(rpc: SellRpc, token: Address, block: bigint, cache: CoinSlotCache, random: (n: number) => Uint8Array = randomBytes): Promise<CoinSlot | null | 'failed'> {
  const k = token.toLowerCase();
  if (cache.has(k)) return cache.get(k)!;
  // Solady first: one call, where a mapping search on a Solady token spends forty-one for nothing.
  const holder = `0x${Buffer.from(random(20)).toString('hex')}` as Address, marker = 1_000_003n, solady = { layout: 'solady' } as const;
  let value: unknown;
  try {
    value = await rpc.request({ method: 'eth_call', params: [{ to: token, data: encodeFunctionData({ abi: balanceOfAbi, functionName: 'balanceOf', args: [holder] }) }, toHex(block),
      { [token]: { stateDiff: { [holdingKey(solady, holder)]: pad(toHex(marker)) } } }] });
  } catch (error) { if (rpcStopReason(error)) throw error; return 'failed'; }
  if (typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value) && BigInt(value) === marker) { cache.set(k, solady); return solady; }
  const found = await balanceSlot(rpc, token, block, { random });
  if (found.failed) return 'failed';
  cache.set(k, found.balance);
  return found.balance;
}
export async function slotOf(rpc: SellRpc, token: Address, block: bigint, cache: SlotCache): Promise<BalanceSlot | null | 'failed'> {
  const k = token.toLowerCase();
  if (cache.has(k)) return cache.get(k)!;
  const found = await balanceSlot(rpc, token, block);
  if (found.failed) return 'failed';
  cache.set(k, found.balance);
  return found.balance;
}

export interface PlanDeps {
  rpc: SellRpc; block: bigint; addrs: RobinhoodAddresses; slots: SlotCache;
  /** The coin's latest check, if any: the curve's terms come from it. */
  probed: RobinhoodProbed | undefined;
  /** Whether the coin's pool hook is one EKO reviewed (the chain's facts); asked only of a pool that has a hook. */
  hookReviewed: () => boolean;
  /** ETH per whole quote token (ChainAdapter.quoteNative), null while unknown. */
  quoteNative: (token: Address) => number | null;
}

/**
 * The sell route, as the live check picks it (chains/robinhood/probe.ts): a Pons coin's own curve while it trades,
 * otherwise its v4 pool when the key hashes to its pool id, in native ETH or in the pool's quote token. A pool whose
 * hook EKO has not reviewed is not checked: the hook can change what a swap returns, so a simulated sell says nothing.
 */
export async function planExit(coin: RobinhoodCoinState, d: PlanDeps): Promise<ExitPlan> {
  const eth: ExitQuote = { token: null, symbol: 'ETH', kind: 'ETH', decimals: 18, ethPer: 1 };
  if (coin.launchpad === 'pons' && coin.curve && !coin.graduated) {
    if (!d.probed) return { notChecked: 'pending' };
    const pons = d.probed.pons;
    if (!pons || pons.curve.toLowerCase() !== coin.curve.address.toLowerCase() || pons.graduated || pons.readyToGraduate) return { notChecked: 'no_route' };
    return { route: { venue: 'pons_curve', coin: coin.token, curve: pons.curve }, quote: eth };
  }
  const key = coin.key && (coin.graduated || coin.launchpad !== 'pons') && v4PoolId(coin.key).toLowerCase() === coin.poolId.toLowerCase() ? coin.key : null;
  if (!key) return { notChecked: 'no_route' };
  if (key.hooks !== zeroAddress) {
    if (!d.probed) return { notChecked: 'pending' };
    if (!d.hookReviewed()) return { notChecked: 'unreviewed_hook' };
  }
  const base = { venue: 'uniswap_v4' as const, coin: coin.token, poolId: coin.poolId, manager: coin.manager, quoter: d.addrs.v4Quoter, key, hookData: '0x' as Hex };
  if (key.currency0 === zeroAddress) return key.currency1.toLowerCase() === coin.token.toLowerCase() ? { route: base, quote: eth } : { notChecked: 'no_route' };
  // A pool quoted in a token (long.xyz in WETH, USDG or a stock token): the probe holds the quote through its balance slot.
  const q = coin.quoteConverted;
  if (!q || coin.quote === zeroAddress) return { notChecked: 'no_route' };
  const ethPer = d.quoteNative(coin.quote);
  if (!ethPer || !Number.isFinite(ethPer) || ethPer <= 0) return { notChecked: 'no_price' };
  const slot = await slotOf(d.rpc, coin.quote, d.block, d.slots);
  if (slot === 'failed') return { notChecked: 'sim_failed' };
  if (!slot) return { notChecked: 'no_route' };
  return { route: { ...base, quote: { token: coin.quote, balance: slot } }, quote: { token: coin.quote, symbol: q.symbol, kind: q.kind, decimals: q.decimals, ethPer } };
}

/**
 * The RPC as the probe sees it, with the coin's balance at the probe's address set to `amount` on the probe's own call
 * (the one that carries the probe's code as an override). Every other call passes through unchanged.
 */
export function holding(rpc: SellRpc, coin: Address, slot: CoinSlot, amount: bigint): SellRpc {
  return {
    request({ method, params }) {
      if (method !== 'eth_call' || params.length < 3) return rpc.request({ method, params });
      const [call, block, overrides] = params as [{ to: Address }, string, Record<string, { code?: Hex; stateDiff?: Record<string, Hex> }>];
      if (!overrides?.[call.to]?.code) return rpc.request({ method, params });
      const own = overrides[coin]?.stateDiff ?? {};
      return rpc.request({ method, params: [call, block, { ...overrides, [coin]: { stateDiff: { ...own, [holdingKey(slot, call.to)]: pad(toHex(amount)) } } }] });
    },
  };
}

/**
 * Why a sell cannot go through: it reverted; the pool has no liquidity left; or the pool cannot take the whole amount
 * (the swap stops part way).
 */
export type CannotSell = 'reverted' | 'no_liquidity' | 'pool_limit';
/** The probe's own revert when a swap did not use up its input (V4Probe and V4TokenProbe: require(..., "debit")). */
export const DEBIT_REVERT = concat(['0x08c379a0', encodeAbiParameters([{ type: 'string' }], ['debit'])]).toLowerCase() as Hex;

/** The dust buy's value, as a share of the position and within these bounds in USD (or ETH when ETH's price is unknown). */
export const DUST = { share: 0.001, minUsd: 0.1, maxUsd: 10, minEth: 0.00005, maxEth: 0.005 } as const;
/** The reference sell's value in USD (or ETH). */
export const SMALL = { usd: 1, eth: 0.0005 } as const;

export interface ExitInput {
  coin: RobinhoodCoinState; plan: { route: SellRoute; quote: ExitQuote }; slot: CoinSlot; amount: bigint; block: bigint;
  /** Multicall3, for reading a pool the probe could not buy from. */
  multicall3: Address;
  /** ETH in USD now, null while unknown. */
  ethUsd: number | null;
  random?: (n: number) => Uint8Array;
}
export type ExitOutcome =
  | { status: 'sellable'; out: bigint; outEth: number; valueEth: number; priceImpactPct: number | null; feesPct: number | null; totalPct: number }
  | { status: 'cannot_sell'; why: CannotSell; smallerSells: boolean }
  | { status: 'not_checked'; reason: NotChecked };

const clampPct = (x: number) => Math.round(Math.min(100, Math.max(0, x * 100)) * 100) / 100;
/** Scale a bigint by a positive float (six significant places are plenty for a probe size). */
const scale = (v: bigint, f: number) => v * BigInt(Math.max(1, Math.round(f * 1e9))) / 1_000_000_000n;
/** A sell that went through: what it sold and what it returned (in the quote's base units). */
const sold = (p: SellProbe) => p.tokens !== null && p.returnedWei !== null && (p.status === 'sellable' || p.reason === 'returns_under_5pct')
  ? { tokens: BigInt(p.tokens), returned: BigInt(p.returnedWei) } : null;

/**
 * Sell `amount` (base units) at `block`, and a small reference sell beside it. The price EKO shows (the coin's last
 * trade, ETH per 1e18 base units) values the position; without one there is nothing to compare against.
 */
export async function runExit(rpc: SellRpc, x: ExitInput): Promise<ExitOutcome> {
  const priceHype = x.coin.trades.at(-1)?.priceHype ?? 0;
  if (!(priceHype > 0) || !Number.isFinite(priceHype)) return { status: 'not_checked', reason: 'no_price' };
  const { quote, route } = x.plan, valueEth = Number(x.amount) / 1e18 * priceHype;
  const usd = x.ethUsd && x.ethUsd > 0 ? x.ethUsd : null;
  const dustEth = usd ? Math.min(DUST.maxUsd / usd, Math.max(DUST.minUsd / usd, valueEth * DUST.share)) : Math.min(DUST.maxEth, Math.max(DUST.minEth, valueEth * DUST.share));
  const dust = scale(10n ** BigInt(quote.decimals), dustEth / quote.ethPer);
  if (dust <= 0n) return { status: 'not_checked', reason: 'sim_failed' };
  const smallEth = usd ? SMALL.usd / usd : SMALL.eth;
  const small = valueEth > smallEth ? scale(x.amount, smallEth / valueEth) : x.amount;
  const opts = x.random ? { random: x.random } : {};
  const sell = (amount: bigint) => runSellProbe(holding(rpc, x.coin.token, x.slot, amount), route, dust, x.block, opts);
  const [exit, ref] = await Promise.all([sell(x.amount), small > 0n && small < x.amount ? sell(small) : Promise.resolve(null)]);

  // The balance override must have held: the probe sold at least the amount, or the run says nothing about it.
  if (exit.tokens !== null && BigInt(exit.tokens) < x.amount) return { status: 'not_checked', reason: 'sim_failed' };
  const refSold = ref ? sold(ref) : null;
  if (exit.status === 'sell_failed' && exit.reason === 'sell_reverted') {
    const why = route.venue === 'uniswap_v4' && exit.revert?.toLowerCase() === DEBIT_REVERT ? 'pool_limit' : 'reverted';
    return { status: 'cannot_sell', why, smallerSells: !!refSold };
  }
  if (exit.status === 'buy_failed' && route.venue === 'uniswap_v4') {
    const pool = await readPool(rpc, route, x.amount, x.block, x.multicall3);
    if (pool && pool.liquidity === 0n && !pool.quoted) return { status: 'cannot_sell', why: 'no_liquidity', smallerSells: false };
    return { status: 'not_checked', reason: 'sim_failed' };
  }
  const s = sold(exit);
  if (!s || s.tokens <= 0n) return { status: 'not_checked', reason: 'sim_failed' };

  const out = s.returned * x.amount / s.tokens;
  const unit = 10 ** quote.decimals, outEth = Number(out) / unit * quote.ethPer;
  const perExit = Number(s.returned) / Number(s.tokens);
  // No reference sell: the amount is already about the reference size, so the size moves the price no further.
  const perRef = ref === null ? perExit : refSold && refSold.tokens > 0n ? Number(refSold.returned) / Number(refSold.tokens) : null;
  const priceImpactPct = perRef ? clampPct(1 - perExit / perRef) : null;
  // ETH per base unit: the reference sell's, against the price shown.
  const feesPct = perRef ? clampPct(1 - perRef / unit * quote.ethPer / (priceHype / 1e18)) : null;
  return { status: 'sellable', out, outEth, valueEth, priceImpactPct, feesPct, totalPct: clampPct(valueEth > 0 ? 1 - outEth / valueEth : 0) };
}

const multicallAbi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)']);
const managerAbi = parseAbi(['function extsload(bytes32 slot) view returns (bytes32)']);
const quoterAbi = parseAbi(['struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)']);
/** v4's PoolManager keeps pools in a mapping at slot 6; a pool's in-range liquidity is the fourth word of its state (StateLibrary). */
const POOLS_SLOT = 6n, LIQUIDITY_OFFSET = 3n;

/**
 * A v4 pool read directly, in one eth_call through Multicall3 (each part may fail on its own): its liquidity at the
 * current price, and what the V4Quoter says selling `amount` returns (null when the quote reverts). Null when the read
 * itself fails: a provider failure is never taken for an empty pool.
 */
export async function readPool(rpc: SellRpc, route: Extract<SellRoute, { venue: 'uniswap_v4' }>, amount: bigint, block: bigint, multicall3: Address): Promise<{ liquidity: bigint | null; quoted: bigint | null } | null> {
  const state = BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [route.poolId, POOLS_SLOT])));
  const coinIs1 = route.key.currency1.toLowerCase() === route.coin.toLowerCase();
  const calls = [
    { target: route.manager, allowFailure: true, callData: encodeFunctionData({ abi: managerAbi, functionName: 'extsload', args: [toHex(state + LIQUIDITY_OFFSET, { size: 32 })] }) },
    { target: route.quoter, allowFailure: true, callData: encodeFunctionData({ abi: quoterAbi, functionName: 'quoteExactInputSingle',
      args: [{ poolKey: route.key, zeroForOne: !coinIs1, exactAmount: amount >= 2n ** 128n ? 2n ** 128n - 1n : amount, hookData: route.hookData }] }) },
  ];
  let out: unknown;
  try {
    out = await rpc.request({ method: 'eth_call', params: [{ to: multicall3, data: encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [calls] }), gas: toHex(30_000_000n) }, toHex(block)] });
  } catch (error) { if (rpcStopReason(error)) throw error; return null; }
  try {
    const [liq, quote] = decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: out as Hex });
    const liquidity = liq?.success && liq.returnData.length === 66 ? BigInt(liq.returnData) & (2n ** 128n - 1n) : null;
    const quoted = quote?.success ? decodeFunctionResult({ abi: quoterAbi, functionName: 'quoteExactInputSingle', data: quote.returnData })[0] : null;
    return { liquidity, quoted };
  } catch { return null; }
}
