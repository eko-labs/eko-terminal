import { decodeFunctionResult, encodeFunctionData, formatUnits, getAddress, isAddress, parseAbi, parseUnits, toHex, type Address, type Hex } from 'viem';
import { loadRegistry, rpcStopReason, type BalanceSlot, type SellRpc } from '@eko/chain';
import { toUntrusted, UNTRUSTED_LIMITS } from '@eko/untrusted';
import type { FastifyReply } from 'fastify';
import { limiter } from '../../accounts.js';
import { budgetedRpc } from '../../trade.js';
import { robinhoodAddresses, type RobinhoodAddresses, type RobinhoodCoinState, type RobinhoodProbed } from '../../chains/robinhood/index.js';
import type { CoinState } from '../../tracker.js';
import type { Feature, FeatureContext } from '../index.js';
import { coinSlotOf, NOT_CHECKED, planExit, runExit, type CannotSell, type CoinSlot, type ExitQuote, type NotChecked } from './exit.js';

/**
 * Exit check (flag `exit_check`): GET /v2/coins/:address/exit-check, a simulated sell of the trader's own amount of a
 * coin (exit.ts): what it returns in the pool's quote and in USD, its price impact, the fees and taxes a sell pays, or
 * that it reverts. The amount is `?amount=` whole tokens, or `?wallet=0x…&pct=` a share of what that wallet holds now.
 *
 * Read-only: eth_call with state overrides at the tracker's head, never a signature or a transaction. Each client gets
 * RATE_PER_MIN checks a minute (by IP, and by account when signed in), identical asks within CACHE_MS share one answer,
 * and all checks together stay within RPC_BUDGET.
 */
export const RATE_PER_MIN = 20, CACHE_MS = 5000, CACHE_MAX = 500;
export const RPC_BUDGET = { perMin: 300, inFlight: 8 } as const;
const AMOUNT = /^\d{1,30}(\.\d{1,36})?$/, PCT = /^\d{1,3}(\.\d{1,2})?$/;
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

export interface ExitReply {
  version: 1; coin: Address; symbol: ReturnType<typeof toUntrusted>;
  status: 'sellable' | 'cannot_sell' | 'not_checked';
  reason?: NotChecked; message: string;
  /** The block simulated at, and when. */
  block: number | null; at: string;
  /** The amount sold, in whole tokens (a decimal string). */
  amount: string;
  /** With `wallet`: what it holds now (whole tokens) and the share asked for. */
  holding?: { wallet: Address; balance: string; pct: number };
  quote?: { symbol: string; kind: ExitQuote['kind'] };
  /** What the sell returns, in the quote's whole units and in USD. */
  out?: { quote: number; usd: number | null };
  /** The amount at the price EKO shows. */
  atPrice?: { quote: number; usd: number | null };
  priceImpactPct?: number | null; feesPct?: number | null; totalPct?: number;
  /** Why a sell cannot go through: it reverted, the pool has no liquidity left, or it cannot take the whole amount. */
  why?: CannotSell;
  /** A sell that reverted: whether a small sell (about $1) went through at the same block. */
  smallerSells?: boolean;
}

const fail = (reply: FastifyReply, status: number, error: string, message: string) => reply.code(status).send({ error, message });
const round = (x: number) => Number(x.toPrecision(6));

export interface ExitCheckOptions { random?: (n: number) => Uint8Array; addrs?: RobinhoodAddresses; now?: () => number }

/** Set up the route. Returns the parts tests drive directly. */
export function setup(ctx: FeatureContext, opts: ExitCheckOptions = {}) {
  const { app, edge, auth } = ctx;
  const now = opts.now ?? (() => Date.now());
  const rpc: SellRpc | null = ctx.rpc ? budgetedRpc(ctx.rpc, RPC_BUDGET) : null;
  const perIp = limiter(RATE_PER_MIN, 60_000), perAccount = limiter(RATE_PER_MIN, 60_000);
  const slots = new Map<string, BalanceSlot | null>(), coinSlots = new Map<string, CoinSlot | null>();
  const cache = new Map<string, { until: number; reply: Promise<ExitReply> }>();
  let addrs: RobinhoodAddresses | null = opts.addrs ?? null;

  async function check(coin: RobinhoodCoinState, ask: { amount?: string; wallet?: Address; pct?: number }): Promise<ExitReply> {
    const decimals = coin.decimals ?? 18, nowSec = Math.floor(now() / 1000), block = edge.tracker.head;
    // The symbol as the radar shows it (views.ts coinSummary: the assessment's, read by the coin's check), else the
    // check's own read, else the tracker's. The tracker's alone was empty for coins whose symbol only the check read.
    let assessed: string | undefined;
    try { assessed = edge.assessment(coin.token)?.symbol; } catch { assessed = undefined; }
    const symbol = assessed || edge.probes.get(coin.token.toLowerCase())?.symbol || coin.symbol || '';
    const base: ExitReply = { version: 1, coin: getAddress(coin.token), symbol: toUntrusted(symbol, UNTRUSTED_LIMITS.symbol), status: 'not_checked',
      message: '', block: block > 0n ? Number(block) : null, at: new Date(now()).toISOString(), amount: ask.amount ?? '0' };
    const notChecked = (reason: NotChecked, extra: Partial<ExitReply> = {}): ExitReply => ({ ...base, ...extra, status: 'not_checked', reason, message: NOT_CHECKED[reason] });
    if (edge.chain.profile.key !== 'robinhood') return notChecked('not_robinhood');
    if (!rpc || block <= 0n) return notChecked('sim_failed');
    addrs ??= robinhoodAddresses(loadRegistry());

    // The amount: as given, or the wallet's balance now times the share.
    let amount: bigint, holding: ExitReply['holding'];
    if (ask.wallet) {
      let balance: bigint;
      try {
        const out = await rpc.request({ method: 'eth_call', params: [{ to: coin.token, data: encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [ask.wallet] }) }, toHex(block)] }) as Hex;
        balance = decodeFunctionResult({ abi: erc20, functionName: 'balanceOf', data: out });
      } catch (error) { if (rpcStopReason(error)) throw error; return notChecked('sim_failed'); }
      amount = balance * BigInt(Math.round(ask.pct! * 100)) / 10_000n;
      holding = { wallet: getAddress(ask.wallet), balance: formatUnits(balance, decimals), pct: ask.pct! };
      if (amount <= 0n) return notChecked('not_held', { holding, amount: '0' });
    } else amount = parseUnits(ask.amount!, decimals);
    const asked = { amount: formatUnits(amount, decimals), ...(holding ? { holding } : {}) };

    const probed = edge.probes.get(coin.token.toLowerCase()) as RobinhoodProbed | undefined;
    // The chain's own word on the pool's hook; anything it cannot say counts as not reviewed.
    const hookReviewed = () => { try { return !!probed && edge.chain.facts(coin as unknown as CoinState, probed, nowSec).hook.reviewed; } catch { return false; } };
    const plan = await planExit(coin, { rpc, block, addrs, slots, probed, hookReviewed, quoteNative: t => edge.chain.quoteNative?.(t) ?? null });
    if ('notChecked' in plan) return notChecked(plan.notChecked, asked);
    const quote = { symbol: plan.quote.symbol, kind: plan.quote.kind };
    const slot = await coinSlotOf(rpc, coin.token, block, coinSlots, opts.random);
    if (slot === 'failed') return notChecked('sim_failed', { ...asked, quote });
    if (!slot) return notChecked('balance_unknown', { ...asked, quote });

    const ethUsd = edge.hype.latest && edge.hype.latest > 0 ? edge.hype.latest : null;
    const r = await runExit(rpc, { coin, plan, slot, amount, block, ethUsd, multicall3: addrs.multicall3, ...(opts.random ? { random: opts.random } : {}) });
    if (r.status === 'not_checked') return notChecked(r.reason, { ...asked, quote });
    if (r.status === 'cannot_sell') {
      return { ...base, ...asked, quote, status: 'cannot_sell', why: r.why, smallerSells: r.smallerSells,
        message: r.why === 'no_liquidity' ? 'This coin cannot be sold: its pool has no liquidity left, so a sell returns nothing.'
          : r.why === 'pool_limit' ? `This amount is more than the pool can take: a sell this size would stop part way.${r.smallerSells ? ' A small sell went through at the same block.' : ''}`
          : r.smallerSells ? 'This amount cannot be sold right now: the simulated sell reverted. A small sell went through at the same block.' : 'This coin cannot be sold: the simulated sell reverted.' };
    }
    const usd = (eth: number) => ethUsd === null ? null : Math.round(eth * ethUsd * 100) / 100;
    return { ...base, ...asked, quote, status: 'sellable', message: 'The simulated sell went through.',
      out: { quote: round(Number(r.out) / 10 ** plan.quote.decimals), usd: usd(r.outEth) },
      atPrice: { quote: round(r.valueEth / plan.quote.ethPer), usd: usd(r.valueEth) },
      priceImpactPct: r.priceImpactPct, feesPct: r.feesPct, totalPct: r.totalPct };
  }

  app.get<{ Params: { address: string }; Querystring: { amount?: string; wallet?: string; pct?: string } }>('/v2/coins/:address/exit-check', async (req, reply) => {
    const account = auth?.account(req);
    if (!perIp(req.ip) || (account && !perAccount(account.id))) return fail(reply, 429, 'rate_limited', 'Too many exit checks. Try again in a minute.');
    const { address } = req.params, q = req.query;
    if (!isAddress(address, { strict: false })) return fail(reply, 400, 'bad_request', 'Not an address.');
    const coin = edge.tracker.coin(address) as unknown as RobinhoodCoinState | undefined;
    if (!coin) return fail(reply, 404, 'not_found', `EKO follows ${edge.chain.profile.text.launches} from the last 24 hours on ${edge.chain.profile.name}; this coin is not one of them yet.`);

    // Exactly one way to give the amount.
    let ask: { amount?: string; wallet?: Address; pct?: number };
    if (q.wallet !== undefined || q.pct !== undefined) {
      const pct = Number(q.pct);
      if (q.amount !== undefined || !q.wallet || !isAddress(q.wallet, { strict: false }) || !PCT.test(q.pct ?? '') || !(pct > 0 && pct <= 100)) {
        return fail(reply, 400, 'bad_request', 'Give a wallet address and a share of its balance from 0.01 to 100.');
      }
      ask = { wallet: getAddress(q.wallet), pct };
    } else {
      const amount = (q.amount ?? '').trim();
      if (!AMOUNT.test(amount)) return fail(reply, 400, 'bad_request', 'Enter an amount of tokens, for example 1250 or 0.5.');
      const units = parseUnits(amount, coin.decimals ?? 18);
      if (units <= 0n) return fail(reply, 400, 'bad_request', 'Enter an amount above zero.');
      if (coin.supply > 0n && units > coin.supply) return fail(reply, 400, 'bad_request', 'That is more than this coin\'s whole supply.');
      ask = { amount: formatUnits(units, coin.decimals ?? 18) };
    }

    // Identical asks within CACHE_MS share one answer (and one simulation while it runs).
    const key = `${coin.token.toLowerCase()}|${ask.amount ?? ''}|${ask.wallet?.toLowerCase() ?? ''}|${ask.pct ?? ''}`, t = now();
    let hit = cache.get(key);
    if (!hit || hit.until <= t) {
      if (cache.size >= CACHE_MAX) for (const [k, v] of cache) if (v.until <= t) cache.delete(k);
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
      hit = { until: t + CACHE_MS, reply: check(coin, ask) };
      cache.set(key, hit);
      hit.reply.catch(() => cache.delete(key));
    }
    try { return await hit.reply; }
    catch (error) {
      if (rpcStopReason(error)) return fail(reply, 503, 'sim_unavailable', 'Exit checks are paused for a moment. Try again later.');
      throw error;
    }
  });

  return { check, slots, coinSlots, cache };
}

const feature: Feature = { register(ctx) { setup(ctx); } };
export default feature;
