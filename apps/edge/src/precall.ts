import { getAddress, type Address } from 'viem';
import { launchGroups } from './bundles.js';
import { notTraders } from './flow-stats.js';
import { historyOf, pricedInNative, priceNow, swapLegs, type Positions } from './positions.js';
import { findSnipers } from './snipers.js';
import { MAX_TRADES_PER_COIN, type CoinState } from './tracker.js';

/**
 * Pre-Call Check: given a call timestamp and lookback window, find every wallet that bought the coin in
 * `[callTs - windowSec, callTs]` and measure how much of that position it sold in `(callTs, afterEnd]`.
 *
 * Pure, zero-RPC computation over the trades and token transfers the tracker already holds. Swap leg attribution
 * matches `positions.ts` (`notTraders` + `swapLegs`), and wallet role tags match `top_traders` (`dev`, `bundle`,
 * `sniper` from `coin.creator`, `launchGroups`, and `findSnipers`).
 */
export type PreCallRole = 'dev' | 'sniper' | 'bundle';
export const PRECALL_ROLE_ORDER: readonly PreCallRole[] = ['dev', 'bundle', 'sniper'];

export const DEFAULT_PRECALL_LIMIT = 15;
export const MAX_PRECALL_LIMIT = 50;
export const DEFAULT_WINDOW_MIN = 15;
export const MIN_WINDOW_MIN = 1;
export const MAX_WINDOW_MIN = 120;

export interface PreCallAmount {
  native: number;
  usd: number | null;
}

export interface PreCallWallet {
  wallet: Address;
  roles: PreCallRole[];
  preBought: PreCallAmount;
  postSold: PreCallAmount;
  preBuys: number;
  postSells: number;
  firstBuySecBefore: number;
  firstSellSecAfter: number | null;
  soldPct: number;
  dumpedAfter: boolean;
}

export interface PreCallReport {
  version: 2;
  coin: Address;
  asOfBlock: number;
  native: string;
  callTs: number;
  windowMin: number;
  afterWindowMin: number;
  history: Positions['history'];
  unpriced?: 'quote_not_converted' | 'no_price';
  preBuyers: number;
  sellersAfter: number;
  dumpedCount: number;
  preBought: PreCallAmount;
  soldAfter: PreCallAmount;
  dumpedSharePct: number;
  wallets: PreCallWallet[];
}

export interface PreCallOptions {
  callTs: number;
  windowMin: number;
  excluded: readonly Address[];
  sniperBlocks: number;
  bundle: { firstBlocks: number; minWallets: number };
  publicRouters?: readonly string[];
  native: string;
  nativeUsd: number | null;
  asOfBlock: number;
  nowSec: number;
  limit?: number;
  maxTrades?: number;
}

interface WalletAcc {
  wallet: string;
  preBoughtNative: number;
  preBoughtTokens: bigint;
  preBuys: number;
  earliestPreBuyTs: number | null;
  postSoldNative: number;
  postSoldTokens: bigint;
  postSells: number;
  earliestPostSellTs: number | null;
}

const sig = (n: number) => (n === 0 ? 0 : Number(n.toPrecision(6)));
const amount = (native: number, usd: number | null): PreCallAmount => ({
  native: sig(native),
  usd: usd === null ? null : Math.round(native * usd * 100) / 100,
});

export function preCallReport(coin: CoinState, opts: PreCallOptions): PreCallReport {
  const windowSec = opts.windowMin * 60;
  const windowStart = opts.callTs - windowSec;
  const afterEnd = Math.min(opts.nowSec, opts.callTs + Math.max(windowSec * 2, 3600));
  const afterWindowMin = Math.max(0, Math.round((afterEnd - opts.callTs) / 60));
  const limit = opts.limit ?? DEFAULT_PRECALL_LIMIT;
  const history = historyOf(coin, opts.maxTrades ?? MAX_TRADES_PER_COIN);

  const native = pricedInNative(coin);
  const price = priceNow(coin);
  const unpriced: PreCallReport['unpriced'] = price === null
    ? (native ? 'no_price' : 'quote_not_converted')
    : undefined;

  if (unpriced) {
    return {
      version: 2,
      coin: getAddress(coin.token),
      asOfBlock: opts.asOfBlock,
      native: opts.native,
      callTs: opts.callTs,
      windowMin: opts.windowMin,
      afterWindowMin,
      history,
      unpriced,
      preBuyers: 0,
      sellersAfter: 0,
      dumpedCount: 0,
      preBought: amount(0, opts.nativeUsd),
      soldAfter: amount(0, opts.nativeUsd),
      dumpedSharePct: 0,
      wallets: [],
    };
  }

  const skip = notTraders(coin, opts.excluded);
  const swaps = new Map<string, { in: number; out: number }>();
  for (const t of coin.trades) {
    const k = t.tx.toLowerCase();
    const e = swaps.get(k) ?? { in: 0, out: 0 };
    if (t.side === 'buy') e.in += t.hype;
    else e.out += t.hype;
    swaps.set(k, e);
  }

  const txs = new Map<string, CoinState['flows']>();
  for (const f of coin.flows) {
    const k = f.tx.toLowerCase();
    const list = txs.get(k);
    if (list) list.push(f);
    else txs.set(k, [f]);
  }
  const pools = new Set([coin.manager, ...(coin.curve ? [coin.curve.address] : [])].map(a => a.toLowerCase()));

  const accs = new Map<string, WalletAcc>();
  const getAcc = (w: string): WalletAcc => {
    let a = accs.get(w);
    if (!a) {
      a = {
        wallet: w,
        preBoughtNative: 0,
        preBoughtTokens: 0n,
        preBuys: 0,
        earliestPreBuyTs: null,
        postSoldNative: 0,
        postSoldTokens: 0n,
        postSells: 0,
        earliestPostSellTs: null,
      };
      accs.set(w, a);
    }
    return a;
  };

  for (const [tx, flows] of txs) {
    const swap = swaps.get(tx);
    if (!swap) continue;
    const ts = flows[0]!.ts;
    const inPre = ts >= windowStart && ts <= opts.callTs;
    const inPost = ts > opts.callTs && ts <= afterEnd;
    if (!inPre && !inPost) continue;

    const nets = new Map<string, bigint>();
    for (const f of flows) {
      if (!skip.has(f.from)) nets.set(f.from, (nets.get(f.from) ?? 0n) - f.value);
      if (!skip.has(f.to)) nets.set(f.to, (nets.get(f.to) ?? 0n) + f.value);
    }
    const legs = swapLegs(flows, pools, nets);
    const buy = (w: string, net: bigint) => swap.in > 0 && net > 0n && legs.fromPool.has(w);
    const sell = (w: string, net: bigint) => swap.out > 0 && net < 0n && legs.toPool.has(w);

    let up = 0n, down = 0n;
    for (const [w, net] of nets) {
      if (buy(w, net)) up += net;
      else if (sell(w, net)) down -= net;
    }

    for (const [w, net] of nets) {
      if (net === 0n) continue;
      if (inPre && buy(w, net) && up > 0n) {
        const paid = swap.in * (Number(net) / Number(up));
        const a = getAcc(w);
        a.preBoughtNative += paid;
        a.preBoughtTokens += net;
        a.preBuys++;
        a.earliestPreBuyTs = a.earliestPreBuyTs === null ? ts : Math.min(a.earliestPreBuyTs, ts);
      } else if (inPost && sell(w, net) && down > 0n) {
        const n = -net;
        const got = swap.out * (Number(n) / Number(down));
        const a = getAcc(w);
        a.postSoldNative += got;
        a.postSoldTokens += n;
        a.postSells++;
        a.earliestPostSellTs = a.earliestPostSellTs === null ? ts : Math.min(a.earliestPostSellTs, ts);
      }
    }
  }

  const buyers = [...accs.values()].filter(a => a.preBoughtTokens > 0n);

  const roles = new Map<string, PreCallRole[]>();
  const addRole = (w: string, r: PreCallRole) => {
    const k = w.toLowerCase();
    const list = roles.get(k) ?? [];
    if (!list.includes(r)) list.push(r);
    roles.set(k, list);
  };
  if (buyers.length > 0) {
    addRole(coin.creator, 'dev');
    for (const s of findSnipers(coin, [...opts.excluded], {}, opts.sniperBlocks)) addRole(s.wallet, 'sniper');
    const groups = launchGroups(coin, {
      excluded: opts.excluded,
      firstBlocks: opts.bundle.firstBlocks,
      minWallets: opts.bundle.minWallets,
      ...(opts.publicRouters ? { publicRouters: opts.publicRouters } : {}),
    });
    for (const b of groups.bundles) {
      for (const w of b.wallets) if (w !== coin.creator.toLowerCase()) addRole(w, 'bundle');
    }
    for (const list of roles.values()) list.sort((a, b) => PRECALL_ROLE_ORDER.indexOf(a) - PRECALL_ROLE_ORDER.indexOf(b));
  }

  let sellersAfter = 0;
  let dumpedCount = 0;
  let totalPreBoughtNative = 0;
  let totalSoldAfterNative = 0;
  let totalPreTokens = 0n;
  let totalSoldOfPreTokens = 0n;

  const evaluated = buyers.map(a => {
    const soldPct = a.postSoldTokens === 0n
      ? 0
      : Math.min(100, Math.round((Number(a.postSoldTokens) / Number(a.preBoughtTokens)) * 1000) / 10);
    const dumpedAfter = soldPct >= 50;
    if (a.postSoldTokens > 0n) sellersAfter++;
    if (dumpedAfter) dumpedCount++;
    totalPreBoughtNative += a.preBoughtNative;
    totalSoldAfterNative += a.postSoldNative;
    totalPreTokens += a.preBoughtTokens;
    totalSoldOfPreTokens += a.postSoldTokens > a.preBoughtTokens ? a.preBoughtTokens : a.postSoldTokens;

    return {
      acc: a,
      wallet: {
        wallet: getAddress(a.wallet),
        roles: roles.get(a.wallet.toLowerCase()) ?? [],
        preBought: amount(a.preBoughtNative, opts.nativeUsd),
        postSold: amount(a.postSoldNative, opts.nativeUsd),
        preBuys: a.preBuys,
        postSells: a.postSells,
        firstBuySecBefore: Math.max(0, opts.callTs - a.earliestPreBuyTs!),
        firstSellSecAfter: a.earliestPostSellTs === null ? null : Math.max(0, a.earliestPostSellTs - opts.callTs),
        soldPct,
        dumpedAfter,
      } satisfies PreCallWallet,
    };
  });

  evaluated.sort((a, b) =>
    b.acc.postSoldNative - a.acc.postSoldNative
    || b.acc.preBoughtNative - a.acc.preBoughtNative
    || a.wallet.firstBuySecBefore - b.wallet.firstBuySecBefore,
  );

  const dumpedSharePct = totalPreTokens > 0n
    ? Math.min(100, Math.round((Number(totalSoldOfPreTokens) / Number(totalPreTokens)) * 1000) / 10)
    : 0;

  return {
    version: 2,
    coin: getAddress(coin.token),
    asOfBlock: opts.asOfBlock,
    native: opts.native,
    callTs: opts.callTs,
    windowMin: opts.windowMin,
    afterWindowMin,
    history,
    preBuyers: buyers.length,
    sellersAfter,
    dumpedCount,
    preBought: amount(totalPreBoughtNative, opts.nativeUsd),
    soldAfter: amount(totalSoldAfterNative, opts.nativeUsd),
    dumpedSharePct,
    wallets: evaluated.slice(0, limit).map(e => e.wallet),
  };
}
