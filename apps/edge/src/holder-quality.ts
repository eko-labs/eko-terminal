import { getAddress, type Address } from 'viem';
import type { CoinState } from './tracker.js';
import { wholeTokens, type Positions } from './positions.js';
import { notTraders } from './flow-stats.js';

/**
 * Holder quality for one coin: separates meaningful holders from dust wallets and transfer-only (airdrop/farmed)
 * wallets, and builds a bucketed holder-count growth trend from the transfers EKO already holds. Pure, zero RPC.
 */
export const DEFAULT_THRESHOLD_USD = 10;
export const DEFAULT_TREND_BUCKETS = 24;

export interface HolderTrendPoint {
  ts: number;
  holders: number;
}

export interface HolderQuality {
  version: 2;
  coin: Address;
  asOfBlock: number;
  history: Positions['history'];
  totalHolders: number;
  realHolders: number;
  dustHolders: number;
  dustPct: number;
  transferOnlyHolders: number;
  transferOnlyPct: number;
  thresholdMode: 'usd' | 'supply_pct';
  thresholdUsd: number | null;
  trend: HolderTrendPoint[];
}

export interface HolderQualityOptions {
  excluded: readonly string[];
  nativeUsd: number | null;
  asOfBlock?: number;
  thresholdUsd?: number;
  nowSec?: number;
  buckets?: number;
}

export interface HolderQualitySummary {
  totalHolders: number;
  realHolders: number;
  neverBoughtPct: number;
}

const pct1 = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0);

function computeHolderCounts(coin: CoinState, book: Positions, opts: { nativeUsd: number | null; thresholdUsd?: number }) {
  const active = book.wallets.filter(w => w.balance > 0n);
  const totalHolders = active.length;

  const hasUsd = book.price !== null && book.price > 0 && opts.nativeUsd !== null && opts.nativeUsd > 0;
  const thresholdUsd = opts.thresholdUsd ?? DEFAULT_THRESHOLD_USD;

  let realHolders = 0;
  let thresholdMode: 'usd' | 'supply_pct';
  let resolvedThresholdUsd: number | null;

  if (hasUsd) {
    const usdPerToken = book.price! * opts.nativeUsd!;
    for (const w of active) {
      if (wholeTokens(w.balance, book.decimals) * usdPerToken >= thresholdUsd) realHolders++;
    }
    thresholdMode = 'usd';
    resolvedThresholdUsd = thresholdUsd;
  } else {
    const supply = coin.supply;
    for (const w of active) {
      if (w.balance * 10_000n >= supply) realHolders++;
    }
    thresholdMode = 'supply_pct';
    resolvedThresholdUsd = null;
  }

  const dustHolders = totalHolders - realHolders;
  const dustPct = pct1(dustHolders, totalHolders);
  const transferOnlyHolders = active.filter(w => w.buys === 0 && w.transferredIn > 0n).length;
  const transferOnlyPct = pct1(transferOnlyHolders, totalHolders);

  return {
    totalHolders,
    realHolders,
    dustHolders,
    dustPct,
    transferOnlyHolders,
    transferOnlyPct,
    thresholdMode,
    thresholdUsd: resolvedThresholdUsd,
  };
}

/** Lightweight pure helper for Radar rows: computes realHolders and neverBoughtPct without trend replay. */
export function holderQualitySummary(
  coin: CoinState,
  book: Positions,
  opts: { nativeUsd: number | null; thresholdUsd?: number },
): HolderQualitySummary | undefined {
  const counts = computeHolderCounts(coin, book, opts);
  if (counts.totalHolders === 0) return undefined;
  return {
    totalHolders: counts.totalHolders,
    realHolders: counts.realHolders,
    neverBoughtPct: counts.transferOnlyPct,
  };
}

/** Compute real vs dust holders, transfer-only holders, and a bucketed holder-count trend from cached state. */
export function holderQuality(coin: CoinState, book: Positions, opts: HolderQualityOptions): HolderQuality {
  const counts = computeHolderCounts(coin, book, opts);
  const buckets = Math.max(1, Math.floor(opts.buckets ?? DEFAULT_TREND_BUCKETS));
  const trend = holderTrend(coin, opts.excluded, opts.nowSec, buckets, counts.totalHolders);
  const asOfBlock = opts.asOfBlock ?? Math.max(coin.block, coin.flows.at(-1)?.block ?? 0, coin.trades.at(-1)?.block ?? 0);

  return {
    version: 2,
    coin: getAddress(coin.token),
    asOfBlock,
    history: book.history,
    totalHolders: counts.totalHolders,
    realHolders: counts.realHolders,
    dustHolders: counts.dustHolders,
    dustPct: counts.dustPct,
    transferOnlyHolders: counts.transferOnlyHolders,
    transferOnlyPct: counts.transferOnlyPct,
    thresholdMode: counts.thresholdMode,
    thresholdUsd: counts.thresholdUsd,
    trend,
  };
}

/**
 * Single O(flows) pass over `coin.flows` tracking positive-balance wallet count (excluding protocol/burn addresses)
 * and sampling up to `buckets` evenly spaced snapshot points from launch/first flow through `endTs`.
 */
function holderTrend(
  coin: CoinState,
  excluded: readonly string[],
  nowSec: number | undefined,
  buckets: number,
  currentHolders: number,
): HolderTrendPoint[] {
  const flows = coin.flows;
  if (flows.length === 0) return [];

  const startTs = flows[0]!.ts || coin.ts;
  let lastFlowTs = startTs;
  for (let i = 0; i < flows.length; i++) {
    const t = flows[i]!.ts;
    if (t > lastFlowTs) lastFlowTs = t;
  }
  const endTs = Math.max(lastFlowTs, nowSec ?? lastFlowTs);

  const skip = notTraders(coin, excluded);
  const balances = new Map<string, bigint>();
  let holders = 0;

  const applyDelta = (addr: string, delta: bigint) => {
    if (delta === 0n) return;
    const key = addr.toLowerCase();
    if (skip.has(key)) return;
    const prev = balances.get(key) ?? 0n;
    const next = prev + delta;
    if (prev <= 0n && next > 0n) holders++;
    else if (prev > 0n && next <= 0n) holders--;
    balances.set(key, next);
  };

  const applyFlow = (idx: number) => {
    const f = flows[idx]!;
    if (f.value === 0n) return;
    applyDelta(f.from, -f.value);
    applyDelta(f.to, f.value);
  };

  if (endTs <= startTs || buckets <= 1) {
    for (let i = 0; i < flows.length; i++) applyFlow(i);
    return [{ ts: endTs, holders: currentHolders }];
  }

  const span = endTs - startTs;
  const count = Math.min(buckets, span + 1);
  const points: HolderTrendPoint[] = [];
  let cursor = 0;

  for (let i = 0; i < count; i++) {
    const isLast = i === count - 1;
    const targetTs = isLast ? endTs : Math.round(startTs + (span * i) / (count - 1));
    if (isLast) {
      while (cursor < flows.length) applyFlow(cursor++);
      points.push({ ts: endTs, holders: currentHolders });
    } else {
      while (cursor < flows.length && flows[cursor]!.ts <= targetTs) applyFlow(cursor++);
      points.push({ ts: targetTs, holders });
    }
  }

  return points;
}
