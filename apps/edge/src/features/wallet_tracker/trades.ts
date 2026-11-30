import { tradeWallets } from '../../flow-stats.js';
import type { Trade } from '../../market.js';
import type { CoinState } from '../../tracker.js';

/** One trade of a coin EKO follows, with the wallet behind it (lowercase addresses). */
export interface WalletTrade {
  wallet: string; coin: string; side: 'buy' | 'sell';
  /** Native currency traded, and its USD value when the native price was known at the time it was indexed. */
  native: number; usd: number | null;
  ts: number; block: number; tx: string;
}

export interface WalletIndexOptions {
  /** Trades kept per wallet (the newest). */
  perWallet?: number;
  /** Trades kept in all for wallets nobody tracks; the least recently active wallets are dropped first. */
  budget?: number;
  /** Trades older than this are dropped (default 25 h, the tracker's own memory window). */
  maxAgeSec?: number;
}

/**
 * Trades indexed by the wallet behind them, built only from what the tracker already holds: each coin's trades and
 * token transfers (a swap's own `sender` is the router, so the wallet is the one whose balance moved: flow-stats.ts).
 * No chain reads. Each scan looks only at trades that arrived since the last one.
 *
 * Memory is bounded twice: `perWallet` trades per wallet, and a shared `budget` for wallets nobody tracks (least
 * recently active dropped first). Wallets an account tracks are pinned outside the budget, so a busy chain never
 * pushes them out; there are at most (accounts x the per-account limit) of them, and each still keeps `perWallet`.
 */
export class WalletTradeIndex {
  private readonly loose = new Map<string, WalletTrade[]>();
  private readonly pinned = new Map<string, WalletTrade[]>();
  private pins = new Set<string>();
  private looseSize = 0;
  /** The newest trade seen per coin: the next scan starts after it. */
  private readonly cursors = new WeakMap<CoinState, Trade>();
  private readonly perWallet: number;
  private readonly budget: number;
  private readonly maxAgeSec: number;

  constructor(opts: WalletIndexOptions = {}) {
    this.perWallet = opts.perWallet ?? 50;
    this.budget = opts.budget ?? 60_000;
    this.maxAgeSec = opts.maxAgeSec ?? 90_000;
  }

  /** Total trades held (both kinds of wallet), for tests and health. */
  get size(): number { let n = this.looseSize; for (const rows of this.pinned.values()) n += rows.length; return n; }
  get wallets(): number { return this.loose.size + this.pinned.size; }

  /** The wallets someone tracks. Their trades move out of (or back into) the shared budget. */
  pin(wallets: Iterable<string>) {
    const next = new Set([...wallets].map(w => w.toLowerCase()));
    for (const w of this.pins) if (!next.has(w)) {
      const rows = this.pinned.get(w);
      this.pinned.delete(w);
      if (rows?.length) { this.loose.set(w, rows); this.looseSize += rows.length; }
    }
    for (const w of next) if (!this.pins.has(w)) {
      const rows = this.loose.get(w);
      if (rows) { this.loose.delete(w); this.looseSize -= rows.length; this.pinned.set(w, rows); }
    }
    this.pins = next;
    this.trim();
  }

  /**
   * Index the trades that arrived since the last scan. `excluded` names a coin's protocol addresses (routers, hooks)
   * that are never a trader. `onTrade` sees each newly indexed trade, oldest first. Returns how many were indexed.
   */
  scan(coins: Iterable<CoinState>, nowSec: number, opts: { excluded?: (c: CoinState) => readonly string[]; nativeUsd?: number | null; onTrade?: (t: WalletTrade) => void } = {}): number {
    const cutoff = nowSec - this.maxAgeSec, fresh: WalletTrade[] = [];
    for (const coin of coins) {
      const trades = coin.trades, newest = trades.at(-1);
      if (!newest) continue;
      const last = this.cursors.get(coin);
      if (last === newest) continue;
      // Usually the last one seen is near the end; when it was trimmed away, take what came after its block.
      const at = last ? trades.lastIndexOf(last) : -1;
      const todo = at >= 0 ? trades.slice(at + 1) : last ? trades.filter(t => t.block > last.block) : trades.filter(t => t.ts >= cutoff);
      this.cursors.set(coin, newest);
      if (!todo.length) continue;
      const wallets = tradeWallets(recentFlows(coin, todo), new Set(todo.map(t => t.tx.toLowerCase())), opts.excluded?.(coin) ?? []);
      const key = coin.token.toLowerCase();
      for (const t of todo) {
        const wallet = wallets.get(t.tx.toLowerCase())?.[t.side];
        if (!wallet || t.ts < cutoff) continue;
        fresh.push({ wallet, coin: key, side: t.side, native: t.hype, usd: opts.nativeUsd ? t.hype * opts.nativeUsd : null, ts: t.ts, block: t.block, tx: t.tx.toLowerCase() });
      }
    }
    fresh.sort((a, b) => a.block - b.block || a.ts - b.ts);
    for (const t of fresh) { this.add(t); opts.onTrade?.(t); }
    this.expire(cutoff);
    this.trim();
    return fresh.length;
  }

  /** The newest trades of these wallets, newest first. */
  recent(wallets: readonly string[], limit = 100): WalletTrade[] {
    const rows: WalletTrade[] = [];
    for (const w of new Set(wallets.map(x => x.toLowerCase()))) rows.push(...(this.pinned.get(w) ?? this.loose.get(w) ?? []));
    return rows.sort((a, b) => b.block - a.block || b.ts - a.ts).slice(0, limit);
  }

  private add(t: WalletTrade) {
    const pinned = this.pins.has(t.wallet), map = pinned ? this.pinned : this.loose;
    const rows = map.get(t.wallet) ?? [];
    if (rows.some(r => r.tx === t.tx && r.coin === t.coin && r.side === t.side)) return;
    rows.push(t);
    let added = 1;
    if (rows.length > this.perWallet) { added -= rows.length - this.perWallet; rows.splice(0, rows.length - this.perWallet); }
    // Re-insert so the map's order is least recently active first.
    map.delete(t.wallet); map.set(t.wallet, rows);
    if (!pinned) this.looseSize += added;
  }

  private expire(cutoff: number) {
    for (const map of [this.loose, this.pinned]) for (const [w, rows] of map) {
      if (rows[0] && rows[0].ts >= cutoff) continue;
      const kept = rows.filter(r => r.ts >= cutoff);
      if (map === this.loose) this.looseSize -= rows.length - kept.length;
      if (kept.length) map.set(w, kept); else map.delete(w);
    }
  }

  private trim() {
    while (this.looseSize > this.budget) {
      const [w, rows] = this.loose.entries().next().value!;
      this.loose.delete(w); this.looseSize -= rows.length;
    }
  }
}

/** The coin with only its transfers from the oldest new trade's block on: the attribution reads only those. */
function recentFlows(coin: CoinState, todo: readonly Trade[]): CoinState {
  let from = Infinity;
  for (const t of todo) if (t.block < from) from = t.block;
  const flows = coin.flows;
  let i = flows.length;
  while (i > 0 && flows[i - 1]!.block >= from) i--;
  return i === 0 ? coin : { ...coin, flows: flows.slice(i) };
}
