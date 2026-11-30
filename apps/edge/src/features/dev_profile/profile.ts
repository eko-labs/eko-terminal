import { getAddress, type Address } from 'viem';
import { toUntrusted, UNTRUSTED_LIMITS } from '@eko/untrusted';
import type { Untrusted } from '@eko/shared';
import type { HistoryStore, StoredLaunch } from '../../history.js';
import type { CoinState } from '../../tracker.js';

/**
 * A deployer's profile from EKO's memory (history.ts): every launch EKO recorded for the wallet, newest first, with
 * EKO's first and strongest verdict and how it ended; the wallets that funded it and its crew, each with their own
 * launch counts. Pure over the store and the tracker's live window: nothing here calls the chain.
 *
 * "How it ended" is only what was measured:
 * - the 24 h outcome the history store recorded (outcomes.ts): `unsellable` (a sell check failed), `collapsed` (the price
 *   fell 90% or more from its peak while the deployer and its linked wallets sold), `dev_dumped` (the deployer and its
 *   linked wallets sold over half of what they bought or held, and at least 1% of supply, within the first hour),
 *   `survived` (none of these by 24 h);
 * - `still_trading`: no bad 24 h outcome and the live tracker saw a trade in the last hour;
 * - `no_trades`: nobody traded it beyond its launch transaction, so there was nothing to measure;
 * - `pending`: no outcome recorded yet (younger than a day, or not measured yet).
 * The store records no liquidity removal as an outcome, so a profile never says liquidity was pulled.
 */
export type VerdictLevel = 'clear' | 'info' | 'monitor' | 'danger' | 'pending';
export type Ended = 'unsellable' | 'collapsed' | 'dev_dumped' | 'survived' | 'still_trading' | 'no_trades' | 'pending';
export interface DevLaunch {
  token: Address; name: Untrusted; symbol: Untrusted; launchpad: string; launchedAt: string; block: number;
  /** EKO's first verdict and the strongest it reached (any check at its strongest); null when EKO never checked it. */
  firstVerdict: VerdictLevel | null; strongestVerdict: VerdictLevel | null;
  /** The checks that reached Monitor or Danger, strongest first. */
  flags: { id: string; level: string }[];
  ended: Ended;
  /** When the 24 h outcome was measured (null for still_trading, no_trades and pending). */
  endedAt: string | null;
  /** 'live': checked as it launched; 'replay': rebuilt later from its logs (no sell check). */
  source: 'live' | 'replay' | null;
}
export interface DevWallet { address: Address; launches: number }
export interface DevProfile {
  address: Address;
  /** False when this server keeps no launch history (no HISTORY_DB): every list is empty and nothing was measured. */
  available: boolean;
  summary: { launches: number; danger: number; stillTrading: number; ended: Record<Exclude<Ended, 'still_trading'>, number> };
  launches: DevLaunch[];
  /** The launch list stops at LAUNCH_LIMIT; the summary counts them all. */
  truncated: boolean;
  funding: {
    /** traced: a funder was found; none: traced and nobody paid it first (bridged in, say); pending: not traced yet. */
    status: 'traced' | 'none' | 'pending';
    /** Who paid it first, then who paid that wallet, as far as EKO traced (at most FUNDING_HOPS). A hub ends the chain. */
    funders: (DevWallet & { fundedAt: string | null; tx: string | null; hub: boolean })[];
  };
  /** Other deployers paid by the same funder (not a hub), and deployers this wallet paid itself. */
  crew: (DevWallet & { relation: 'same_funder' | 'funded_by_this' })[];
  coverage: { since: string | null; horizon: '24h' };
}

export const LAUNCH_LIMIT = 200;
export const FUNDING_HOPS = 3;
const CREW_LIMIT = 50;
const RANK: Record<string, number> = { pending: 0, clear: 1, info: 2, monitor: 3, danger: 4 };
const ENDED: Record<string, 'unsellable' | 'collapsed' | 'dev_dumped'> = { honeypot: 'unsellable', rugged: 'collapsed', dumped: 'dev_dumped' };
const iso = (sec: number | null | undefined) => sec ? new Date(sec * 1000).toISOString() : null;
const lc = (a: string) => a.toLowerCase();
const DANGER_SQL = `(level = 'danger' OR first_level = 'danger' OR matches LIKE '%"level":"danger"%')`;

export function strongest(l: StoredLaunch): VerdictLevel | null {
  const levels = [l.firstLevel, l.level, ...l.matches.map(m => m.level)].filter((v): v is VerdictLevel => !!v && v in RANK);
  return levels.length ? levels.reduce((a, b) => RANK[b]! > RANK[a]! ? b : a) : null;
}

/** A trade other than the launch transaction within the last hour, seen by the live tracker. */
export function tradedLastHour(coin: CoinState | undefined, nowSec: number): boolean {
  return !!coin && coin.trades.some(t => t.ts >= nowSec - 3600 && lc(t.tx) !== lc(coin.tx));
}

export function endedOf(l: StoredLaunch, outcome24h: { outcome: string; at: number } | undefined, live: boolean, nowSec: number): { ended: Ended; at: number | null } {
  const bad = outcome24h && ENDED[outcome24h.outcome];
  if (bad) return { ended: bad, at: outcome24h.at };
  if (live) return { ended: 'still_trading', at: null };
  if (outcome24h?.outcome === 'survived') return { ended: 'survived', at: outcome24h.at };
  if (nowSec - l.createdTs >= 86_400 && l.swaps !== null && l.swaps < 2) return { ended: 'no_trades', at: null };
  return { ended: 'pending', at: null };
}

export function emptyProfile(address: Address, available: boolean): DevProfile {
  return { address, available, summary: { launches: 0, danger: 0, stillTrading: 0, ended: { unsellable: 0, collapsed: 0, dev_dumped: 0, survived: 0, no_trades: 0, pending: 0 } },
    launches: [], truncated: false, funding: { status: 'pending', funders: [] }, crew: [], coverage: { since: null, horizon: '24h' } };
}

/** The profile of `address` from the store, with `coin` giving the tracker's live state of a launch (undefined outside its window). */
export function devProfile(store: HistoryStore, address: Address, nowSec: number, coin: (token: Address) => CoinState | undefined = () => undefined): DevProfile {
  const me = lc(address), out = emptyProfile(address, true);
  const launchCount = (wallets: string[]) => {
    if (!wallets.length) return new Map<string, number>();
    const rows = store.query<{ d: string; n: number }>(`SELECT deployer AS d, count(*) AS n FROM launches WHERE deployer IN (${wallets.map(() => '?').join(',')}) GROUP BY deployer`, ...wallets.map(lc));
    return new Map(rows.map(r => [r.d, Number(r.n)]));
  };

  const rows = store.launchesBy(address, LAUNCH_LIMIT);
  const outcomes = new Map(store.query<{ token: string; outcome: string; at: number }>(
    `SELECT o.token, o.outcome, o.at FROM outcomes o JOIN launches l ON l.token = o.token WHERE l.deployer = ? AND o.horizon = '24h'`, me).map(r => [r.token, r]));
  out.launches = rows.map(l => {
    const e = endedOf(l, outcomes.get(lc(l.token)), tradedLastHour(coin(l.token), nowSec), nowSec);
    return { token: l.token, name: toUntrusted(l.name ?? '', UNTRUSTED_LIMITS.name), symbol: toUntrusted(l.symbol ?? '', UNTRUSTED_LIMITS.symbol),
      launchpad: l.launchpad, launchedAt: iso(l.createdTs)!, block: l.createdBlock, firstVerdict: l.firstLevel, strongestVerdict: strongest(l),
      flags: l.matches.filter(m => m.level === 'monitor' || m.level === 'danger').sort((a, b) => RANK[b.level]! - RANK[a.level]!),
      ended: e.ended, endedAt: iso(e.at), source: l.source };
  });

  // Totals cover every launch, not only the listed ones; launches past the list are older than a day, so none is live.
  const total = Number(store.query<{ n: number }>('SELECT count(*) AS n FROM launches WHERE deployer = ?', me)[0]!.n);
  out.truncated = total > rows.length;
  out.summary.launches = total;
  out.summary.danger = Number(store.query<{ n: number }>(`SELECT count(*) AS n FROM launches WHERE deployer = ? AND ${DANGER_SQL}`, me)[0]!.n);
  for (const l of out.launches) if (l.ended === 'still_trading') out.summary.stillTrading++; else out.summary.ended[l.ended]++;
  if (out.truncated) {
    // The unlisted launches: their bad and survived outcomes from the store, the rest without an outcome.
    const listed = new Set(rows.map(l => lc(l.token)));
    let rest = total - rows.length;
    for (const [token, o] of outcomes) if (!listed.has(token)) {
      const kind = ENDED[o.outcome] ?? (o.outcome === 'survived' ? 'survived' as const : null);
      if (kind) { out.summary.ended[kind]++; rest--; }
    }
    out.summary.ended.pending += Math.max(0, rest);
  }

  // Funding: who paid this wallet first, and who paid that one, while traced and not a hub.
  const traced = store.funder(address);
  out.funding.status = traced ? (traced.funder ? 'traced' : 'none') : 'pending';
  const seen = new Set([me]);
  let step = traced;
  while (step?.funder && out.funding.funders.length < FUNDING_HOPS && !seen.has(lc(step.funder))) {
    const hub = store.isHub(step.funder);
    out.funding.funders.push({ address: step.funder, launches: 0, fundedAt: iso(step.fundedTs), tx: step.tx, hub });
    seen.add(lc(step.funder));
    if (hub) break;
    step = store.funder(step.funder);
  }

  // The crew: deployers paid by the same (non-hub) funder, and deployers this wallet paid.
  const first = out.funding.funders[0];
  const deployersPaidBy = (funder: string) => store.query<{ d: string }>(
    `SELECT DISTINCT l.deployer AS d FROM funders f JOIN launches l ON l.deployer = f.wallet WHERE f.funder = ? AND f.wallet <> ? LIMIT ${CREW_LIMIT}`, lc(funder), me).map(r => r.d);
  const crew = new Map<string, 'same_funder' | 'funded_by_this'>();
  if (first && !first.hub) for (const d of deployersPaidBy(first.address)) crew.set(d, 'same_funder');
  for (const d of deployersPaidBy(address)) if (!crew.has(d)) crew.set(d, 'funded_by_this');
  const counts = launchCount([...crew.keys(), ...out.funding.funders.map(f => f.address)]);
  for (const f of out.funding.funders) f.launches = counts.get(lc(f.address)) ?? 0;
  out.crew = [...crew].map(([d, relation]) => ({ address: getAddress(d), launches: counts.get(d) ?? 0, relation }))
    .sort((a, b) => b.launches - a.launches || a.address.localeCompare(b.address));

  out.coverage.since = iso(store.query<{ t: number | null }>('SELECT min(created_ts) AS t FROM launches')[0]!.t);
  return out;
}
