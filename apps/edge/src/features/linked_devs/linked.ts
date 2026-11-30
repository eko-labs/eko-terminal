import { getAddress, type Address } from 'viem';
import { toUntrusted, UNTRUSTED_LIMITS } from '@eko/untrusted';
import type { Untrusted } from '@eko/shared';
import type { HistoryStore, Outcome, StoredLaunch } from '../../history.js';

/**
 * Linked devs: the other deployers tied to a dev by funding, and how their coins ended, read from EKO's memory
 * (history.ts). Pure over the store: nothing here calls the chain; the route may queue a funder trace.
 *
 * A deployer is linked when one of these holds, among wallets whose funder EKO traced:
 * - `same_funder`: the wallet that first paid the dev also first paid that deployer;
 * - `funded_this_dev`: that deployer is the wallet that first paid the dev;
 * - `funded_by_this_dev`: the dev is the wallet that first paid that deployer.
 * A hub (a funder that paid HUB_FUNDEES or more traced wallets: a bridge relayer, an exchange) ties no one together:
 * its fundees are not linked through it, and a dev that is itself a hub links no fundees. The answer says when that
 * happened, so "no links" is never read as a clean record. An untraced funder is `pending` ("not traced yet").
 *
 * Outcomes are only what the store measured (outcomes.ts): the 24 h outcome, or a bad 1 h outcome while the 24 h one is
 * not in yet. A coin without one has `outcome: null`.
 */
export type Tie = 'same_funder' | 'funded_this_dev' | 'funded_by_this_dev';
export type VerdictLevel = 'clear' | 'info' | 'monitor' | 'danger' | 'pending';
export interface LinkedCoin {
  token: Address; name: Untrusted; symbol: Untrusted; launchpad: string; launchedAt: string;
  /** EKO's first verdict and its latest one; null when EKO never checked the coin. */
  firstVerdict: VerdictLevel | null; verdict: VerdictLevel | null;
  outcome: Outcome | null; outcomeHorizon: '1h' | '24h' | null;
}
export type OutcomeCounts = Record<Outcome, number> & { none: number };
export interface LinkedDev {
  address: Address; ties: Tie[];
  /** Every launch EKO recorded for it, and how they ended; `coins` lists the newest COINS_PER_DEV. */
  launches: number; outcomes: OutcomeCounts; coins: LinkedCoin[]; truncated: boolean;
}
export interface LinkedDevs {
  /** The dev looked up (for a coin: its deployer; null when the coin's deployer is not known). */
  dev: Address | null;
  coin: Address | null;
  /** False when this server keeps no launch history (HISTORY_DB=off): nothing is linked and nothing was measured. */
  available: boolean;
  funding: {
    /** traced: a funder was found; none: traced, nobody paid it first; hub: its funder is a hub; pending: not traced yet. */
    status: 'traced' | 'none' | 'hub' | 'pending';
    funder: Address | null; fundedAt: string | null;
    /** A trace of the dev's funder was queued by this request (it runs in the background, behind live work). */
    queued: boolean;
  };
  /** The dev itself paid HUB_FUNDEES or more traced wallets: those are not linked to it. */
  devIsHub: boolean;
  /** The dev's own launch count, for context. */
  devLaunches: number;
  linked: LinkedDev[];
  /** The linked list stops at LINKED_LIMIT; the summary covers the listed ones. */
  truncated: boolean;
  summary: { devs: number; coins: number } & OutcomeCounts;
  coverage: { since: string | null; checkedAt: string };
}

export const LINKED_LIMIT = 50;
export const COINS_PER_DEV = 25;
const BAD = new Set<string>(['rugged', 'honeypot', 'dumped']);
const iso = (sec: number | null | undefined) => sec ? new Date(sec * 1000).toISOString() : null;
const lc = (a: string) => a.toLowerCase();
const zero = (): OutcomeCounts => ({ rugged: 0, honeypot: 0, dumped: 0, survived: 0, none: 0 });
const LEVELS = new Set(['clear', 'info', 'monitor', 'danger', 'pending']);
const level = (v: string | null): VerdictLevel | null => v && LEVELS.has(v) ? v as VerdictLevel : null;

export function emptyLinked(dev: Address | null, coin: Address | null, available: boolean, nowSec: number): LinkedDevs {
  return { dev, coin, available, funding: { status: 'pending', funder: null, fundedAt: null, queued: false }, devIsHub: false, devLaunches: 0,
    linked: [], truncated: false, summary: { devs: 0, coins: 0, ...zero() }, coverage: { since: null, checkedAt: iso(nowSec)! } };
}

/** The deployers `funder` first paid (other than `except`), at most `limit`. */
function deployersPaidBy(store: HistoryStore, funder: string, except: string, limit: number): string[] {
  return store.query<{ d: string }>(`SELECT DISTINCT l.deployer AS d FROM funders f JOIN launches l ON l.deployer = f.wallet WHERE f.funder = ? AND f.wallet <> ? LIMIT ${limit}`,
    lc(funder), lc(except)).map(r => r.d);
}

/** The linked devs of `dev` from the store. */
export function linkedDevs(store: HistoryStore, dev: Address, nowSec: number): LinkedDevs {
  const me = lc(dev), out = emptyLinked(dev, null, true, nowSec);
  out.devLaunches = Number(store.query<{ n: number }>('SELECT count(*) AS n FROM launches WHERE deployer = ?', me)[0]!.n);

  // The dev's own funder, and whether it can tie anyone.
  const traced = store.funder(dev), funder = traced?.funder ?? null, funderHub = funder ? store.isHub(funder) : false;
  out.funding = { status: !traced ? 'pending' : !funder ? 'none' : funderHub ? 'hub' : 'traced', funder, fundedAt: iso(traced?.fundedTs), queued: false };
  out.devIsHub = store.isHub(dev);

  const ties = new Map<string, Set<Tie>>();
  const tie = (d: string, t: Tie) => { if (d === me) return; let s = ties.get(d); if (!s) ties.set(d, s = new Set()); s.add(t); };
  if (funder && !funderHub) {
    if (store.query<{ n: number }>('SELECT count(*) AS n FROM launches WHERE deployer = ?', lc(funder))[0]!.n) tie(lc(funder), 'funded_this_dev');
    for (const d of deployersPaidBy(store, funder, dev, LINKED_LIMIT + 1)) tie(d, 'same_funder');
  }
  if (!out.devIsHub) for (const d of deployersPaidBy(store, dev, dev, LINKED_LIMIT + 1)) tie(d, 'funded_by_this_dev');
  if (!ties.size) { out.coverage.since = since(store); return out; }

  // Launch counts and outcome counts per linked deployer, in one pass over their launches.
  const wallets = [...ties.keys()], marks = wallets.map(() => '?').join(',');
  const counts = new Map<string, OutcomeCounts>();
  for (const r of store.query<{ d: string; outcome: string | null; n: number }>(`
      SELECT l.deployer AS d, coalesce(o24.outcome, CASE WHEN o1.outcome IN ('rugged','honeypot','dumped') THEN o1.outcome END) AS outcome, count(*) AS n
      FROM launches l LEFT JOIN outcomes o24 ON o24.token = l.token AND o24.horizon = '24h' LEFT JOIN outcomes o1 ON o1.token = l.token AND o1.horizon = '1h'
      WHERE l.deployer IN (${marks}) GROUP BY 1, 2`, ...wallets)) {
    let c = counts.get(r.d); if (!c) counts.set(r.d, c = zero());
    const k = r.outcome && r.outcome in c ? r.outcome as Outcome : 'none';
    c[k] += Number(r.n);
  }
  const total = (c: OutcomeCounts | undefined) => c ? c.rugged + c.honeypot + c.dumped + c.survived + c.none : 0;
  const bad = (c: OutcomeCounts | undefined) => c ? c.rugged + c.honeypot + c.dumped : 0;
  const ranked = wallets.sort((a, b) => bad(counts.get(b)) - bad(counts.get(a)) || total(counts.get(b)) - total(counts.get(a)) || a.localeCompare(b));
  out.truncated = ranked.length > LINKED_LIMIT;

  out.linked = ranked.slice(0, LINKED_LIMIT).map(d => {
    const rows = store.launchesBy(d, COINS_PER_DEV), c = counts.get(d) ?? zero();
    const outcomes = outcomesOf(store, rows);
    const order: Tie[] = ['funded_this_dev', 'same_funder', 'funded_by_this_dev'];
    return { address: getAddress(d), ties: order.filter(t => ties.get(d)!.has(t)), launches: total(c), outcomes: c, truncated: total(c) > rows.length,
      coins: rows.map(l => ({ token: l.token, name: toUntrusted(l.name ?? '', UNTRUSTED_LIMITS.name), symbol: toUntrusted(l.symbol ?? '', UNTRUSTED_LIMITS.symbol),
        launchpad: l.launchpad, launchedAt: iso(l.createdTs)!, firstVerdict: level(l.firstLevel), verdict: level(l.level), ...(outcomes.get(lc(l.token)) ?? { outcome: null, outcomeHorizon: null }) })) };
  });
  for (const l of out.linked) {
    out.summary.devs++; out.summary.coins += l.launches;
    for (const k of ['rugged', 'honeypot', 'dumped', 'survived', 'none'] as const) out.summary[k] += l.outcomes[k];
  }
  out.coverage.since = since(store);
  return out;
}

/** Each listed coin's measured outcome: the 24 h one, or a bad 1 h one until the 24 h one is in. */
function outcomesOf(store: HistoryStore, rows: StoredLaunch[]): Map<string, { outcome: Outcome; outcomeHorizon: '1h' | '24h' }> {
  const out = new Map<string, { outcome: Outcome; outcomeHorizon: '1h' | '24h' }>();
  if (!rows.length) return out;
  for (const r of store.query<{ token: string; horizon: '1h' | '24h'; outcome: Outcome }>(
    `SELECT token, horizon, outcome FROM outcomes WHERE token IN (${rows.map(() => '?').join(',')}) ORDER BY horizon`, ...rows.map(l => lc(l.token)))) {
    // '1h' sorts before '24h', so a 24 h outcome replaces the 1 h one.
    if (r.horizon === '24h' || BAD.has(r.outcome)) out.set(r.token, { outcome: r.outcome, outcomeHorizon: r.horizon });
  }
  return out;
}

const since = (store: HistoryStore) => iso(store.query<{ t: number | null }>('SELECT min(created_ts) AS t FROM launches')[0]!.t);

/** A coin's deployer as the store recorded it, else as the live tracker saw it; null when unknown or the coin itself. */
export function deployerOf(store: HistoryStore | undefined, coin: Address, live: Address | undefined): Address | null {
  const d = store?.launch(coin)?.deployer ?? live ?? null;
  return d && lc(d) !== lc(coin) ? getAddress(d) : null;
}
