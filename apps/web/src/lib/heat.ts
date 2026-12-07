import type { RadarRow } from '@eko/shared';
import { pick } from './chain';
export type HeatRow = Omit<RadarRow, 'rank' | 'exitCost1kPct'> & { exitCost1kPct?: number };
export type Heat = 'hot' | 'fading' | 'normal' | 'avoid' | 'scanning';
export type Mark = { kind: 'shimmer' | 'ember'; level: 1 | 2 | 3 } | null;
export interface HotThresholds {
  readonly ratio: number;
  readonly trades: number;
  readonly volumeUsd: number;
  readonly newTrades: number;
  readonly newVolumeUsd: number;
  readonly heavyTrades: number;
  readonly heavyVolumeUsd: number;
  readonly minBuyers: number;
}
/**
 * Hot is unusual trading for any coin: last-hour USD volume at least `ratio` times the coin's usual hour (its average
 * over up to 23 earlier hours), with enough trades and distinct buyers that one wallet cannot make it. A coin with less
 * than an hour of earlier trading has no usual hour, so it needs a busy first hour instead. A coin trading heavily in
 * absolute terms is Hot whatever its usual hour: a coin a few hours past its launch is measured against that launch and
 * never qualified (on 2026-10-12, $21,600 and 202 trades in the hour against a $271,650 usual hour). Thresholds are
 * calibrated per chain because hourly volume scale differs between Elysium and Robinhood Chain. Agent buying, when
 * measured, is another path. None is a recommendation.
 */
export const HOT_BY_CHAIN = {
  elysium: { ratio: 3, trades: 10, volumeUsd: 1_000, newTrades: 25, newVolumeUsd: 5_000, heavyTrades: 50, heavyVolumeUsd: 10_000, minBuyers: 1 },
  robinhood: { ratio: 2.5, trades: 6, volumeUsd: 750, newTrades: 12, newVolumeUsd: 1_500, heavyTrades: 25, heavyVolumeUsd: 3_500, minBuyers: 2 },
} as const satisfies Record<'elysium' | 'robinhood', HotThresholds>;
export const HOT: HotThresholds = pick<HotThresholds>(HOT_BY_CHAIN);
/**
 * Subtle warm shimmer when wallet-label `flow` is unavailable (live edge rows carry measured buy/sell `flow.activity`
 * instead): non-falling, real volume and trades from multiple buyers, with clear buy-side demand or volume lifting above
 * the coin's usual hour.
 */
export const WARM_ACTIVITY = { volumeUsd: 400, trades: 4, minBuyers: 2, buyPct: 55, buyMovePct: 1.5, ratio: 1.5, momentum: 60 } as const;
/** Last-hour volume against the usual hour; a new coin is measured against a nominal $250 hour. */
export const activityRatio = (c: Pick<HeatRow, 'volume1hUsd' | 'volumeBaselineUsd'>) =>
  c.volume1hUsd === undefined ? 0 : c.volume1hUsd / Math.max(c.volumeBaselineUsd ?? 0, 250);
export function activityHot(c: HeatRow, thresholds: HotThresholds = HOT): boolean {
  if (c.unavailable?.includes('volume') || c.volume1hUsd === undefined || c.trades1h === undefined) return false;
  if (!c.unavailable?.includes('change') && c.change1hPct < 0) return false;
  if (c.trades1h < thresholds.trades || c.volume1hUsd < thresholds.volumeUsd) return false;
  const buyers = c.flow?.activity?.buyers;
  if (buyers !== undefined && buyers < thresholds.minBuyers) return false;
  if (c.trades1h >= thresholds.heavyTrades && c.volume1hUsd >= thresholds.heavyVolumeUsd) return true;
  if (c.volumeBaselineUsd === undefined) return c.trades1h >= thresholds.newTrades && c.volume1hUsd >= thresholds.newVolumeUsd;
  return c.volume1hUsd >= thresholds.ratio * c.volumeBaselineUsd;
}
function activityWarm(c: HeatRow): boolean {
  if (c.unavailable?.includes('change') || c.unavailable?.includes('volume')) return false;
  if (c.change1hPct < 1 || c.volume1hUsd === undefined || c.trades1h === undefined) return false;
  const act = c.flow?.activity;
  if (!act || act.buyers < WARM_ACTIVITY.minBuyers || c.trades1h < WARM_ACTIVITY.trades || c.volume1hUsd < WARM_ACTIVITY.volumeUsd) return false;
  const total = act.buyUsd + act.sellUsd;
  const buyPct = total > 0 ? (act.buyUsd / total) * 100 : 0;
  if (buyPct >= WARM_ACTIVITY.buyPct && c.change1hPct >= WARM_ACTIVITY.buyMovePct) return true;
  return c.volumeBaselineUsd !== undefined && c.volumeBaselineUsd > 0
    && c.volume1hUsd >= WARM_ACTIVITY.ratio * c.volumeBaselineUsd
    && momentumAtLeast(c, WARM_ACTIVITY.momentum);
}
/**
 * The momentum part of the EKO score (the hour's move, volume against its usual hour and buys against sells), when it
 * was measured; the heat marks read it where they once read the beta signal. Undefined when missing: the predicates
 * that use it then pass on price and flow alone.
 */
export const momentumOf = (c: Pick<HeatRow, 'ekoScore'>) => c.ekoScore && !c.ekoScore.missing?.includes('momentum') ? c.ekoScore.parts.momentum : undefined;
const momentumAtLeast = (c: HeatRow, n: number) => { const m = momentumOf(c); return m === undefined || m >= n; };
const momentumUnder = (c: HeatRow, n: number) => { const m = momentumOf(c); return m === undefined || m < n; };
/** The original agent path: strong momentum, rising price and agents at least 30% of buyers. Needs measured flow. */
const agentHot = (c: HeatRow) => !c.unavailable?.includes('flow') && !c.unavailable?.includes('change')
  && momentumAtLeast(c, 70) && c.change1hPct >= 0 && c.flow.agentPct >= 30;
export function heatOf(c: HeatRow, { pending = false, thresholds = HOT }: { pending?: boolean; thresholds?: HotThresholds } = {}): Heat {
  if (pending || c.verdictPending || c.verdict === 'pending') return 'scanning';
  if (c.verdict === 'danger') return 'avoid';
  if (activityHot(c, thresholds) || agentHot(c)) return 'hot';
  if (!c.unavailable?.includes('change') && c.change1hPct <= -2 && momentumUnder(c, 62)) return 'fading';
  return 'normal';
}
/** The tag a row shows: Danger rows keep their Danger styling but still say Hot when trading is unusual. */
export function displayHeat(c: HeatRow, options: { pending?: boolean; thresholds?: HotThresholds } = {}): Heat {
  const heat = heatOf(c, options);
  return heat === 'avoid' && activityHot(c, options.thresholds) ? 'hot' : heat;
}
export function marking(c: HeatRow, { pending = false, redFlag = false, thresholds = HOT }: { pending?: boolean; redFlag?: boolean; thresholds?: HotThresholds } = {}): Mark {
  if (pending || c.verdictPending || c.verdict === 'pending') return null;
  if (c.verdict === 'danger') {
    // TODO(spec): RadarRow has no match confidence; the inspector supplies CoinCard's redFlag predicate.
    return { kind: 'ember', level: redFlag || (c.exitCost1kPct ?? 0) >= 75 || c.topPlaybook === 'honeypot' ? 3 : 2 };
  }
  // Coral means Danger only: a falling coin that is not Danger keeps its Fading tag and dimmed figures, no ember.
  if (heatOf(c, { thresholds }) === 'hot') return { kind: 'shimmer', level: c.change1hPct >= 10 && (activityRatio(c) >= 6 || (!c.unavailable?.includes('flow') && c.flow.agentPct >= 40)) ? 3 : 2 };
  if (!c.unavailable?.includes('change') && !c.unavailable?.includes('flow') && c.change1hPct >= 3 && c.flow.agentPct >= 25 && momentumAtLeast(c, 60)) return { kind: 'shimmer', level: 1 };
  if (c.unavailable?.includes('flow') && activityWarm(c)) return { kind: 'shimmer', level: 1 };
  return null;
}
export const markClass = (m: Mark) => m ? `mk-${m.kind}-${m.level}` : '';
