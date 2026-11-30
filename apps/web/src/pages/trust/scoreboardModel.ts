import type { ScoreboardResponse, ScoreboardRow } from '@eko/shared';
// The API still serves a `milestones` record kind; milestone buys were dropped (owner decision 2026-10-05), so it has no tab.
export const SCOREBOARD_TABS = [
  ['honeypots_refused', 'Traps caught & blocked'], ['calls', 'Calls'], ['honeypots_missed', 'Missed'], ['cohort', 'Weekly cohort'],
] as const;
export function availabilityMessage(value: ScoreboardResponse['availability']['cohort']) {
  if (value.status === 'observed') return `Measured through ${value.through}`;
  return ({ monitoring_missing: 'Monitoring is unavailable.', coverage_gap: 'Monitoring coverage has a gap.', outcomes_unaccepted: 'Measured outcomes have not been accepted yet.', forecast_dependency: 'Forecast grades are unavailable.', d0_gated: 'This record is not available.', milestones_unaccepted: 'This record is not available.' })[value.reason];
}
export function counterText(data: ScoreboardResponse | null, metric: 'refused' | 'missed') {
  if (!data || data.availability[metric].status !== 'observed' || data.counters[metric] === null) return NOT_CHECKED;
  return data.counters[metric]!.toLocaleString('en-US');
}
export function safePostMortem(value: unknown): value is string {
  return typeof value === 'string' && /^\/[a-z0-9/_-]+$/.test(value);
}
export function receiptPath(id: string) { return `/receipt/${encodeURIComponent(id)}`; }
export function rowAnchor(id: string) { return `record-${encodeURIComponent(id)}`; }
export function gradeText(row: ScoreboardRow) {
  return row.grade ?? (row.detail.gradeStatus === 'immature' ? 'Immature' : NOT_CHECKED);
}
/** The one phrase for a value the record has not measured yet (03-FRONTEND's "not checked yet"). */
export const NOT_CHECKED = 'not checked yet';
/** Shown instead of two empty counters until either is measured. */
export const RECORD_NOT_STARTED = 'Counting starts once live monitoring runs and graded outcomes are accepted. Until then, no honeypot is counted as refused or missed.';
/** ISO timestamps as short UTC ("2026-10-04 13:22 UTC"); plain dates stay as they are. */
export function recordTime(ts: string) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(ts);
  return m ? `${m[1]} ${m[2]} UTC` : ts;
}
export const shortCoin = (address: string) => /^0x[0-9a-fA-F]{40}$/.test(address) ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
/** Repeated ungraded calls for one coin collapse into the latest row plus a count of earlier ones. */
export function collapsePendingCalls(rows: readonly ScoreboardRow[]) {
  const earlier = new Map<string, number>(), kept: ScoreboardRow[] = [], seen = new Set<string>();
  for (const row of rows) {
    const pending = row.kind === 'calls' && !row.grade && row.coin;
    if (pending && seen.has(row.coin!)) { earlier.set(row.coin!, (earlier.get(row.coin!) ?? 0) + 1); continue; }
    if (pending) seen.add(row.coin!);
    kept.push(row);
  }
  return { rows: kept, earlier };
}


/** What became of a called coin in the 24 hours after the call, in factual words, independent of its grade. */
export function outcomeText(row: ScoreboardRow): string | null {
  const sold = row.detail.insidersSoldPct;
  switch (row.detail.outcome) {
    case 'honeypot': return 'Became a honeypot';
    case 'rugged': return 'Rugged: insiders sold into a fall of 90% or more';
    case 'dumped': return typeof sold === 'number' ? `Insiders sold ${sold}% of their coins in the first hour` : 'Insiders dumped in the first hour';
    case 'survived': return 'No rug, honeypot or insider dump in 24 hours';
    default: return null;
  }
}

const short = (hex: string) => hex.length > 14 ? `${hex.slice(0, 8)}…${hex.slice(-4)}` : hex;
/** The sell check behind a refusal, as the record keeps it: null for a refusal recorded before checks were kept. */
export function refusalCheck(row: ScoreboardRow): { block: number; route: string; routeAddress: string | null; result: string; revert: string | null } | null {
  const block = row.detail.sellCheckBlock, route = row.detail.sellCheckRoute;
  if (typeof block !== 'number' || typeof route !== 'string') return null;
  const [venue, id = ''] = route.split(':');
  const routeLabel = venue === 'pons_curve' ? `Pons curve ${short(id)}` : venue === 'uniswap_v4' ? `Uniswap v4 pool ${short(id)}` : venue === 'uniswap_v3' ? `Uniswap v3 pool ${short(id)}` : short(route);
  const loss = row.detail.sellCheckLossPct;
  const result = row.detail.sellCheckResult === 'sell_reverted' ? 'the sell reverted'
    : row.detail.sellCheckResult === 'returns_under_5pct' ? `the sell returned under 5% of the buy${typeof loss === 'number' ? ` (${loss}% lost)` : ''}` : 'the sell failed';
  const revert = row.detail.sellCheckResult === 'sell_reverted' && typeof row.detail.sellCheckRevert === 'string' && row.detail.sellCheckRevert.length > 2 ? short(row.detail.sellCheckRevert) : null;
  return { block, route: routeLabel, routeAddress: venue === 'pons_curve' && /^0x[0-9a-fA-F]{40}$/.test(id) ? id : null, result, revert };
}
/** Where anyone can read the sell check's code and run it again at the same block. */
export const SELL_CHECK_SOURCE = 'https://github.com/eko-labs/eko-terminal/blob/main/packages/chain/src/simulation/sell-check.ts';
