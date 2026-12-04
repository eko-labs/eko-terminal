import { getAddress, type Address } from 'viem';
import { toUntrusted, UNTRUSTED_LIMITS } from '@eko/untrusted';
import type { CoinState } from './tracker.js';
import { notTraders, tradeWallets } from './flow-stats.js';
import { pricedInNative } from './positions.js';

/**
 * Pure, strictly factual repeat early-buyer indexing across tracked coins.
 *
 * Measures which non-protocol, non-creator wallets bought within the first 15 minutes of launch on at least two
 * qualifying coins (graduated, or active with >= 10 trades and positive net native flow), and surfaces up to five of
 * those wallets on any given coin along with their net native spend there.
 */
export const EARLY_BUY_WINDOW_SEC = 15 * 60;
export const MIN_GRADUATED_HITS = 2;
export const ACTIVE_MIN_TRADES = 10;
export const MAX_RECENT_SYMBOLS = 5;
export const MAX_SMART_BUYERS = 5;

export interface RepeatEarlyBuyer {
  /** Checksummed wallet address. */
  wallet: Address;
  /** Number of qualifying coins this wallet bought within 15 minutes of launch. */
  graduatedHits: number;
  /** Up to 5 most recent qualifying coin symbols (sanitized plain text). */
  recentSymbols: string[];
}

export interface CoinSmartBuyer extends RepeatEarlyBuyer {
  /** Net native spent on this coin (buys minus sells; 0 if coin is not priced in native currency). */
  netNativeSpent: number;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function cleanSymbol(raw: string | null): string {
  return raw ? toUntrusted(raw, UNTRUSTED_LIMITS.symbol).text : '';
}

function qualifies(coin: CoinState): boolean {
  return coin.graduated || (coin.trades.length >= ACTIVE_MIN_TRADES && coin.netHype > 0);
}

/**
 * Scan qualifying coins for wallets that bought within the first 15 minutes of launch, excluding protocol/pool/router
 * addresses (`excludedOf`) and each coin's creator. Returns wallets with at least 2 qualifying early entries, keyed by
 * lowercase address.
 */
export function indexRepeatEarlyBuyers(
  coins: Iterable<CoinState>,
  excludedOf: (c: CoinState) => ReadonlySet<string>,
): Map<string, RepeatEarlyBuyer> {
  const hits = new Map<string, { ts: number; symbol: string }[]>();

  for (const coin of coins) {
    if (!qualifies(coin)) continue;
    const cutoff = coin.ts + EARLY_BUY_WINDOW_SEC;
    const earlyBuys = coin.trades.filter(t => t.side === 'buy' && t.ts >= coin.ts && t.ts <= cutoff);
    if (!earlyBuys.length) continue;

    const extra = [...excludedOf(coin), coin.creator];
    const skip = notTraders(coin, extra);
    const wallets = tradeWallets(coin, new Set(earlyBuys.map(t => t.tx.toLowerCase())), extra);
    const seen = new Set<string>();
    const symbol = cleanSymbol(coin.symbol);

    for (const t of earlyBuys) {
      const buyer = wallets.get(t.tx.toLowerCase())?.buy;
      if (!buyer) continue;
      const w = buyer.toLowerCase();
      if (skip.has(w) || seen.has(w)) continue;
      seen.add(w);
      const list = hits.get(w) ?? [];
      list.push({ ts: coin.ts, symbol });
      hits.set(w, list);
    }
  }

  const out = new Map<string, RepeatEarlyBuyer>();
  for (const [w, entries] of hits) {
    if (entries.length < MIN_GRADUATED_HITS) continue;
    entries.sort((a, b) => b.ts - a.ts);
    const recentSymbols: string[] = [];
    for (const e of entries) {
      if (!e.symbol || recentSymbols.includes(e.symbol)) continue;
      recentSymbols.push(e.symbol);
      if (recentSymbols.length >= MAX_RECENT_SYMBOLS) break;
    }
    out.set(w, {
      wallet: getAddress(w),
      graduatedHits: entries.length,
      recentSymbols,
    });
  }
  return out;
}

/**
 * Find up to 5 wallets from the repeat early-buyer index that bought `coin`, with their hit count, recent symbols,
 * and net native spent on this coin.
 */
export function smartBuyersInCoin(
  coin: CoinState,
  index: ReadonlyMap<string, RepeatEarlyBuyer>,
  excluded: ReadonlySet<string>,
): CoinSmartBuyer[] {
  if (!index.size || !coin.trades.length) return [];
  const extra = [...excluded, coin.creator];
  const skip = notTraders(coin, extra);
  const wallets = tradeWallets(coin, new Set(coin.trades.map(t => t.tx.toLowerCase())), extra);
  const native = pricedInNative(coin);

  const ledger = new Map<string, { entry: RepeatEarlyBuyer; buys: number; spent: number; received: number }>();
  for (const t of coin.trades) {
    const raw = wallets.get(t.tx.toLowerCase())?.[t.side];
    if (!raw) continue;
    const w = raw.toLowerCase();
    if (skip.has(w)) continue;
    const entry = index.get(w) ?? index.get(getAddress(w));
    if (!entry) continue;
    const row = ledger.get(w) ?? { entry, buys: 0, spent: 0, received: 0 };
    const amt = native ? t.hype : 0;
    if (t.side === 'buy') {
      row.buys++;
      row.spent += amt;
    } else {
      row.received += amt;
    }
    ledger.set(w, row);
  }

  const out: CoinSmartBuyer[] = [];
  for (const row of ledger.values()) {
    if (row.buys <= 0) continue;
    out.push({
      wallet: row.entry.wallet,
      graduatedHits: row.entry.graduatedHits,
      recentSymbols: row.entry.recentSymbols,
      netNativeSpent: round6(row.spent - row.received),
    });
  }
  out.sort((a, b) => b.graduatedHits - a.graduatedHits || b.netNativeSpent - a.netNativeSpent || a.wallet.localeCompare(b.wallet));
  return out.slice(0, MAX_SMART_BUYERS);
}

/**
 * Build the repeat early-buyer index once across `coins` and count how many indexed repeat early buyers bought each
 * coin. Returns a map keyed by lowercase token address, omitting coins with zero smart buyers.
 */
export function countSmartBuyersByCoin(
  coins: Iterable<CoinState>,
  excludedOf: (c: CoinState) => ReadonlySet<string>,
): Map<string, number> {
  const list = Array.isArray(coins) ? coins : [...coins];
  const index = indexRepeatEarlyBuyers(list, excludedOf);
  const counts = new Map<string, number>();
  if (!index.size) return counts;

  for (const coin of list) {
    if (!coin.trades.length) continue;
    const buyTxs = new Set<string>();
    for (const t of coin.trades) if (t.side === 'buy') buyTxs.add(t.tx.toLowerCase());
    if (!buyTxs.size) continue;

    const extra = [...excludedOf(coin), coin.creator];
    const skip = notTraders(coin, extra);
    const wallets = tradeWallets(coin, buyTxs, extra);
    const seen = new Set<string>();

    for (const tx of buyTxs) {
      const buyer = wallets.get(tx)?.buy;
      if (!buyer) continue;
      const w = buyer.toLowerCase();
      if (skip.has(w) || seen.has(w) || !index.has(w)) continue;
      seen.add(w);
    }
    if (seen.size > 0) counts.set(coin.token.toLowerCase(), seen.size);
  }
  return counts;
}
