import type { FastifyInstance } from 'fastify';
import { getAddress, isAddress, type Address } from 'viem';
import { toUntrusted, UNTRUSTED_LIMITS } from '@eko/untrusted';
import type { DeployerHistory, ScoreboardResponse, ScoreboardRow } from '@eko/shared';
import type { FunderTracer } from './funders.js';
import type { Historian } from './historian.js';
import type { HistoryStore, StoredLaunch } from './history.js';
import type { Edge } from './service.js';
import { limiter } from './accounts.js';

const iso = (sec: number | null | undefined) => sec ? new Date(sec * 1000).toISOString() : null;
const RANK: Record<string, number> = { danger: 3, monitor: 2, info: 1, clear: 0 };
// The levels a call row may carry (the web app's verdict levels). A first reading stored in an older word ('info') has none.
/**
 * A refusal's sell check as scoreboard detail (strings and numbers only), so anyone can run it again: the block it was
 * pinned to, the route (a Pons curve or a Uniswap v4 pool), the size in wei, and what came back. Revert bytes are
 * token-controlled: sent as bounded hex, never as text. Refusals recorded before the check was kept have none.
 */
function refusalDetail(raw: unknown, explorerBase?: string): Record<string, string | number> {
  let r: Record<string, unknown>;
  try { r = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { return {}; }
  if (typeof r.block !== 'string' || !/^\d+$/.test(r.block) || typeof r.routeId !== 'string') return {};
  const out: Record<string, string | number> = { sellCheckBlock: Number(r.block), sellCheckRoute: r.routeId.slice(0, 120) };
  if (typeof r.method === 'string') out.sellCheckMethod = r.method.slice(0, 40);
  if (typeof r.sizeWei === 'string' && /^\d+$/.test(r.sizeWei)) out.sellCheckSizeWei = r.sizeWei;
  if (typeof r.reason === 'string') out.sellCheckResult = r.reason.slice(0, 40);
  if (typeof r.exitCostPct === 'number') out.sellCheckLossPct = Math.round(r.exitCostPct * 10) / 10;
  // Revert bytes only where the sell reverted: a sell that returned too little carries the probe's empty error slot.
  if (r.reason === 'sell_reverted' && typeof r.revert === 'string' && /^0x[0-9a-fA-F]*$/.test(r.revert)) out.sellCheckRevert = r.revert.slice(0, 2 + 136);
  if (explorerBase) out.explorerBlock = `${explorerBase}/block/${r.block}`;
  return out;
}
const CALL_LEVELS = new Set(['clear', 'monitor', 'danger', 'pending']);
const BAD = new Set(['rugged', 'honeypot', 'dumped']);

/** Count live honeypot refusals in the store that remain consistent with current in-memory assessments. */
export function countLiveHoneypots(store: HistoryStore, edge: Edge, extraSql = ''): number {
  return store.query<{ token: string }>(`SELECT token FROM launches WHERE source = 'live' AND level = 'danger' AND matches LIKE '%"honeypot","level":"danger"%' ${extraSql}`)
    .filter(r => {
      // Read the already-judged cached verdict when present so list totals never synchronously re-judge 150+ coins.
      const a = edge.cachedAssessment(r.token) ?? edge.assessment(r.token);
      return !a || a.verdict.playbooks.some(x => x.id === 'honeypot' && x.level === 'danger');
    }).length;
}

/** Count all live launches flagged Danger in the persistent history store. */
export function countLiveDanger(store: HistoryStore): number {
  return store.query<{ n: number }>(`SELECT count(*) AS n FROM launches WHERE source = 'live' AND level = 'danger'`)[0]!.n;
}

/**
 * Routes over EKO's memory: a deployer's record (and its crew's), the public scoreboard, and the calibration table the
 * thresholds are refit from. All read-only.
 */
export function registerMemoryRoutes(app: FastifyInstance, edge: Edge, m: { store: HistoryStore; historian?: Historian; funders?: FunderTracer; trading?: { routers: readonly Address[]; permit2: Address } }) {
  const { store } = m;
  const deployerLimit = limiter(60, 60_000);
  const memoryReadLimit = limiter(60, 60_000);
  const PROOF_CACHE_TTL_MS = 15_000;
  let proofCache: { at: number; body: Record<string, unknown> } | null = null;
  const liveHoneypotConsistent = (token: string) => {
    const a = edge.assessment(token);
    return !a || a.verdict.playbooks.some(x => x.id === 'honeypot' && x.level === 'danger');
  };
  const liveDangerConsistent = (token: string) => {
    const a = edge.assessment(token);
    return !a || a.verdict.level === 'danger';
  };
  const countHoneypots = (extraSql = '') => countLiveHoneypots(store, edge, extraSql);

  app.get('/v1/memory', async (req, reply) => {
    if (!memoryReadLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many requests; slow down.' });
    return {
      launches: store.query<{ n: number }>('SELECT count(*) AS n FROM launches')[0]!.n,
      traded: store.query<{ n: number }>('SELECT count(*) AS n FROM launches WHERE swaps >= 2')[0]!.n,
      outcomes: Object.fromEntries(store.query<{ horizon: string; outcome: string; n: number }>('SELECT horizon, outcome, count(*) AS n FROM outcomes GROUP BY 1, 2').map(r => [`${r.horizon}:${r.outcome}`, r.n])),
      funders: store.query<{ n: number }>('SELECT count(*) AS n FROM funders')[0]!.n,
      historian: m.historian?.status() ?? null, funderQueue: m.funders?.pending ?? null, funderCounters: m.funders?.counters ?? null,
    };
  });

  app.get<{ Params: { address: string } }>('/v1/deployers/:address', async (req, reply) => {
    if (!deployerLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many lookups. Try again in a minute.' });
    if (!isAddress(req.params.address, { strict: false })) return reply.code(400).send({ error: 'bad_request', message: 'Not an address.' });
    const deployer = getAddress(req.params.address);
    const own = store.launchesBy(deployer, 200);
    const traced = store.funder(deployer), funder = traced?.funder ?? null, hub = funder ? store.isHub(funder) : false;
    const crewDeployers = funder && !hub ? store.query<{ d: string }>(`SELECT DISTINCT l.deployer AS d FROM funders f JOIN launches l ON l.deployer = f.wallet WHERE f.funder = ? AND f.wallet <> ? LIMIT 50`,
      funder.toLowerCase(), deployer.toLowerCase()).map(r => getAddress(r.d)) : [];
    const crew = crewDeployers.flatMap(d => store.launchesBy(d, 50)).sort((a, b) => b.createdTs - a.createdTs).slice(0, 200);
    const counts = store.query<{ n: number; traded: number; first: number | null; last: number | null }>(
      'SELECT count(*) AS n, sum(CASE WHEN swaps >= 2 THEN 1 ELSE 0 END) AS traded, min(created_ts) AS first, max(created_ts) AS last FROM launches WHERE deployer = ?', deployer.toLowerCase())[0]!;
    const outcomes = { rugged: 0, honeypot: 0, dumped: 0, survived: 0 };
    for (const r of store.query<{ outcome: keyof typeof outcomes; n: number }>(`SELECT o.outcome, count(*) AS n FROM outcomes o JOIN launches l ON l.token = o.token WHERE l.deployer = ? AND o.horizon = '24h' GROUP BY 1`, deployer.toLowerCase())) outcomes[r.outcome] = r.n;
    const flagged = store.query<{ n: number }>(`SELECT count(*) AS n FROM launches WHERE deployer = ? AND level = 'danger'`, deployer.toLowerCase())[0]!.n;
    const row = (l: StoredLaunch, relation: 'deployer' | 'crew') => {
      const o = store.outcomes(l.token);
      return { address: l.token, deployer: l.deployer, relation, name: toUntrusted(l.name ?? '', UNTRUSTED_LIMITS.name), symbol: toUntrusted(l.symbol ?? '', UNTRUSTED_LIMITS.symbol),
        createdAt: iso(l.createdTs)!, block: l.createdBlock, swaps: l.swaps, level: l.level, firstLevel: l.firstLevel,
        flags: l.matches.filter(x => x.level === 'monitor' || x.level === 'danger').sort((a, b) => RANK[b.level]! - RANK[a.level]!),
        outcome1h: o.find(x => x.horizon === '1h')?.outcome ?? null, outcome24h: o.find(x => x.horizon === '24h')?.outcome ?? null, source: l.source };
    };
    const since = store.query<{ t: number | null }>('SELECT min(created_ts) AS t FROM launches')[0]!.t;
    const body: DeployerHistory = {
      deployer, funder: funder ? { address: funder, fundedAt: iso(traced?.fundedTs), hub, tx: traced?.tx ?? null } : null,
      funderStatus: traced ? (funder ? 'traced' : 'none') : 'pending',
      crew: crewDeployers.length ? { id: funder!, deployers: crewDeployers } : null,
      summary: { launches: counts.n, traded: counts.traded ?? 0, flagged, outcomes, firstLaunchAt: iso(counts.first), lastLaunchAt: iso(counts.last) },
      launches: [...own.map(l => row(l, 'deployer')), ...crew.map(l => row(l, 'crew'))],
      coverage: { since: iso(since), launchesThroughBlock: Number(store.meta('historian.launches.block') ?? 0) },
    };
    // Only a wallet that deployed a launch EKO knows is worth tracing, and a page view never jumps ahead of live work.
    if (!traced && own.length) m.funders?.want([deployer], 'lookup');
    return body;
  });

  /**
   * The public record. refused: coins whose live check found a honeypot. missed: coins whose first live check found none
   * and a later check did. calls: live first verdicts graded by the 24 h outcome (Danger and the coin went bad, or Clear
   * and it survived, is a hit; the reverse is a miss; Monitor and Info are not graded). cohort: per day, how launches with
   * no flags fared against all launches.
   */
  app.get<{ Querystring: { kind?: string; cursor?: string } }>('/v1/scoreboard', async (req, reply) => {
    if (!memoryReadLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many requests; slow down.' });
    const kind = req.query.kind ?? 'calls', before = Number(req.query.cursor ?? Number.MAX_SAFE_INTEGER) || Number.MAX_SAFE_INTEGER;
    const since = store.query<{ t: number | null }>(`SELECT min(first_at) AS t FROM launches WHERE source = 'live'`)[0]!.t;
    const refused = countHoneypots();
    const missed = countHoneypots(`AND first_level IN ('clear','info','monitor')`);
    const through = new Date().toISOString(), observed = { status: 'observed' as const, ...(since ? { since: iso(since)! } : {}), through };
    const page = 50;
    let rows: ScoreboardRow[] = [], cursor: string | null = null;
    const explorerBase = edge.chain.profile.explorerUrl.replace(/\/$/, '');
    const base = (l: Record<string, unknown>) => ({ id: `${kind}:${String(l.token)}`, ts: iso(Number(l.first_at ?? l.created_ts))!, coin: getAddress(String(l.token)) as Address });
    if (kind === 'honeypots_refused' || kind === 'honeypots_missed') {
      const extra = kind === 'honeypots_missed' ? `AND first_level IN ('clear','info','monitor')` : '';
      const found = store.query<Record<string, unknown>>(`SELECT * FROM launches WHERE source = 'live' AND level = 'danger' AND matches LIKE '%"honeypot","level":"danger"%' ${extra} AND first_at < ? ORDER BY first_at DESC LIMIT ?`, before, page * 2 + 1)
        .filter(l => liveHoneypotConsistent(String(l.token)));
      rows = found.slice(0, page).map(l => {
        const b = base(l);
        return { ...b, kind, level: 'danger', detail: { event: kind === 'honeypots_refused' ? 'sell_check_failed' : 'honeypot_found_after_first_check', firstLevel: String(l.first_level), explorerToken: `${explorerBase}/token/${b.coin}`, replayEndpoint: `/v1/coins/${b.coin}/sell-check/replay`, ...refusalDetail(l.refusal, explorerBase) } };
      });
      cursor = found.length > page ? String(found[page - 1]!.first_at) : null;
    } else if (kind === 'calls') {
      const found = store.query<Record<string, unknown>>(`SELECT l.*, o.outcome, o.detail FROM launches l JOIN outcomes o ON o.token = l.token AND o.horizon = '24h'
        WHERE l.source = 'live' AND l.first_at < ? ORDER BY l.first_at DESC LIMIT ?`, before, page + 1);
      rows = found.slice(0, page).map(l => {
        const b = base(l);
        const first = String(l.first_level), bad = BAD.has(String(l.outcome)), d = JSON.parse(String(l.detail ?? '{}')) as Record<string, number | null>;
        const grade = first === 'danger' ? (bad ? 'hit' : 'miss') : first === 'clear' ? (bad ? 'miss' : 'hit') : 'n/a';
        return { ...b, kind: 'calls' as const, ...(CALL_LEVELS.has(first) ? { level: first as NonNullable<ScoreboardRow['level']> } : {}), grade: grade as ScoreboardRow['grade'],
          detail: { outcome: String(l.outcome), explorerToken: `${explorerBase}/token/${b.coin}`, ...(typeof d.dropFromPeak === 'number' ? { downFromPeakPct: Math.round(d.dropFromPeak * 1000) / 10 } : {}),
            ...(typeof d.insidersSoldFirstHour === 'number' ? { insidersSoldPct: Math.round(d.insidersSoldFirstHour * 100) } : {}) } };
      });
      cursor = found.length > page ? String(found[page - 1]!.first_at) : null;
    } else if (kind === 'cohort') {
      const days = store.query<{ day: string; eligible: number; evaluated: number; clear: number; clearBad: number; bad: number; cut: number }>(`
        SELECT date(l.created_ts, 'unixepoch') AS day, count(*) AS eligible, count(o.token) AS evaluated,
          sum(CASE WHEN o.token IS NOT NULL AND l.first_level = 'clear' THEN 1 ELSE 0 END) AS clear,
          sum(CASE WHEN l.first_level = 'clear' AND o.outcome IN ('rugged','honeypot','dumped') THEN 1 ELSE 0 END) AS clearBad,
          sum(CASE WHEN o.outcome IN ('rugged','honeypot','dumped') THEN 1 ELSE 0 END) AS bad, max(l.created_block) AS cut
        FROM launches l LEFT JOIN outcomes o ON o.token = l.token AND o.horizon = '24h' WHERE l.swaps >= 2 GROUP BY 1 ORDER BY 1 DESC LIMIT 14`);
      rows = days.flatMap(d => (['clear', 'all'] as const).map(group => {
        const evaluated = group === 'clear' ? d.clear : d.evaluated, bad = group === 'clear' ? d.clearBad : d.bad;
        return { kind: 'cohort' as const, id: `cohort:${d.day}:${group}`, ts: `${d.day}T00:00:00.000Z`, detail: {
          week: d.day, group, eligible: d.eligible, evaluated, immature: Math.max(0, d.eligible - d.evaluated), censored: 0, ungraded: 0,
          rugRateStatus: evaluated ? 'observed' : 'unavailable', ...(evaluated ? { rugRatePct: (bad / evaluated) * 100 } : {}), rugDenominator: evaluated,
          medianStatus: 'unavailable', medianDenominator: 0, horizonSec: 86_400, membershipHash: `${d.day}:${group}:${evaluated}`, outcomeVersion: edge.chain.profile.outcomeVersion, identityVersion: edge.chain.profile.outcomeVersion, cutBlock: d.cut } };
      }));
    }
    const unavailable = { status: 'unavailable' as const, reason: 'monitoring_missing' as const };
    const body: ScoreboardResponse = { rows, cursor, counters: { refused, missed, since: iso(since) },
      availability: { refused: since ? observed : unavailable, missed: since ? observed : unavailable, grades: since ? observed : unavailable,
        forecasts: { status: 'unavailable', reason: 'd0_gated' }, cohort: observed, milestones: { status: 'unavailable', reason: 'd0_gated' } },
      snapshot: String(Number(edge.tracker.head)) };
    return body;
  });

  /**
   * Public verification packet: aggregate tracking totals plus the latest block-pinned honeypot refusals with
   * explorer links and replay parameters so anyone can independently verify EKO's sell-check catches against RPC.
   */
  app.get('/v1/proof', async (req, reply) => {
    if (!memoryReadLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many requests; slow down.' });
    const nowMs = Date.now();
    if (proofCache && nowMs - proofCache.at < PROOF_CACHE_TTL_MS) return proofCache.body;
    const explorerBase = edge.chain.profile.explorerUrl.replace(/\/$/, '');
    const since = store.query<{ t: number | null }>(`SELECT min(first_at) AS t FROM launches WHERE source = 'live'`)[0]!.t;
    const launchesTracked = store.query<{ n: number }>(`SELECT count(*) AS n FROM launches`)[0]!.n;
    const tradedLaunches = store.query<{ n: number }>(`SELECT count(*) AS n FROM launches WHERE swaps >= 2`)[0]!.n;
    const honeypotsRefused = countHoneypots();
    const honeypotsMissed = countHoneypots(`AND first_level IN ('clear','info','monitor')`);
    const dangerFlagsTotal = countLiveDanger(store);
    const grades = store.query<{ clearHits: number; clearMisses: number; dangerHits: number; dangerMisses: number }>(`
      SELECT
        sum(CASE WHEN l.first_level = 'clear' AND o.outcome NOT IN ('rugged','honeypot','dumped') THEN 1 ELSE 0 END) AS clearHits,
        sum(CASE WHEN l.first_level = 'clear' AND o.outcome IN ('rugged','honeypot','dumped') THEN 1 ELSE 0 END) AS clearMisses,
        sum(CASE WHEN l.first_level = 'danger' AND o.outcome IN ('rugged','honeypot','dumped') THEN 1 ELSE 0 END) AS dangerHits,
        sum(CASE WHEN l.first_level = 'danger' AND o.outcome NOT IN ('rugged','honeypot','dumped') THEN 1 ELSE 0 END) AS dangerMisses
      FROM launches l JOIN outcomes o ON o.token = l.token AND o.horizon = '24h' WHERE l.source = 'live'`)[0]!;
    const clearHits = grades.clearHits ?? 0, clearMisses = grades.clearMisses ?? 0;
    const dangerHits = grades.dangerHits ?? 0, dangerMisses = grades.dangerMisses ?? 0;
    const recent = store.query<Record<string, unknown>>(`SELECT * FROM launches WHERE source = 'live' AND level = 'danger' AND matches LIKE '%"honeypot","level":"danger"%' AND refusal IS NOT NULL ORDER BY first_at DESC LIMIT 30`)
      .filter(l => liveHoneypotConsistent(String(l.token)))
      .slice(0, 15);
    const recentRefusals = recent.map(l => {
      const coin = getAddress(String(l.token)) as Address;
      return {
        coin,
        ts: iso(Number(l.first_at ?? l.created_ts))!,
        firstLevel: String(l.first_level),
        explorerToken: `${explorerBase}/token/${coin}`,
        scanPath: `/scan?address=${coin}`,
        replayEndpoint: `/v1/coins/${coin}/sell-check/replay`,
        ...refusalDetail(l.refusal, explorerBase),
      };
    });
    const recentDangerRows = store.query<Record<string, unknown>>(`SELECT * FROM launches WHERE source = 'live' AND level = 'danger' ORDER BY first_at DESC LIMIT 60`)
      .filter(l => liveDangerConsistent(String(l.token)));
    // Prefer coins still active in live memory so callers can immediately cross-check /v1/coins/:addr.
    recentDangerRows.sort((a, b) => Number(!!edge.assessment(String(b.token))) - Number(!!edge.assessment(String(a.token))));
    const recentDangerCatches = recentDangerRows.slice(0, 15).map(l => {
      const coin = getAddress(String(l.token)) as Address;
      const live = edge.assessment(coin);
      let storedMatches: { id: string; level: string }[] = [];
      try { storedMatches = JSON.parse(String(l.matches ?? '[]')) as { id: string; level: string }[]; } catch { storedMatches = []; }
      const playbooks = (live ? live.verdict.playbooks : storedMatches).filter(x => x.level === 'danger').map(x => x.id);
      const block = live?.block ?? Number(l.created_block);
      return {
        coin,
        launchpad: String(l.launchpad),
        ts: iso(Number(l.first_at ?? l.created_ts))!,
        block,
        liveTracked: !!live,
        playbooks,
        explorerToken: `${explorerBase}/token/${coin}`,
        explorerBlock: `${explorerBase}/block/${block}`,
        scanPath: `/scan?address=${coin}`,
      };
    });
    const contracts = m.trading ? [
      ...m.trading.routers.map((address, i) => ({ role: i === 0 ? 'router' : `router_${i + 1}`, address, explorer: `${explorerBase}/address/${address}` })),
      { role: 'permit2', address: m.trading.permit2, explorer: `${explorerBase}/address/${m.trading.permit2}` },
    ] : [];
    const body = {
      chain: {
        key: edge.chain.profile.key,
        id: edge.chain.profile.id,
        name: edge.chain.profile.name,
        rpcUrl: edge.chain.profile.publicRpc,
        explorerUrl: edge.chain.profile.explorerUrl,
      },
      contracts,
      asOfBlock: Number(edge.tracker.head),
      asOf: new Date().toISOString(),
      totals: {
        launchesTracked,
        tradedLaunches,
        honeypotsRefused,
        honeypotsMissed,
        dangerFlagsTotal,
        gradedCalls: clearHits + clearMisses + dangerHits + dangerMisses,
        clearHits,
        clearMisses,
        dangerHits,
        dangerMisses,
        since: iso(since),
      },
      methodology: {
        sellCheck: 'sell-check-1',
        antiSnipeExcluded: true,
        summary: 'Read-only buy-then-sell eth_call simulation using an ephemeral state-override probe at a pinned block after any launchpad anti-snipe fee decay window ends. No custom EKO contracts are deployed or required.',
        gradingDefinitions: 'Graded calls compare a coin’s first live verdict at launch (before post-launch insider selling occurs) against its 24h on-chain outcome: honeypot (sell simulation failed), rugged (price fell >=90% from peak while deployer/linked insiders sold), dumped (deployer/linked insiders sold >50% of holdings and >=1% of supply in hour 1), or survived (none of these). A clearMiss means no launch-time flags were present but insiders later dumped/rugged; missed honeypots are counted separately in honeypotsMissed.',
        sellCheckSource: 'https://github.com/eko-labs/eko-terminal/blob/main/packages/chain/src/simulation/sell-check.ts',
        rulesSource: 'https://github.com/eko-labs/eko-terminal/tree/main/packages/playbooks',
        scoreMathSource: 'https://github.com/eko-labs/eko-terminal/blob/main/packages/shared/src/score.ts',
        outcomesSource: 'https://github.com/eko-labs/eko-terminal/blob/main/apps/edge/src/outcomes.ts',
        replayScript: 'https://github.com/eko-labs/eko-terminal/blob/main/scripts/verify-catches.mjs',
        liveReplayEndpoint: '/v1/coins/:address/sell-check/replay',
        ciVerification: 'https://github.com/eko-labs/eko-terminal/actions/workflows/verify-catches.yml',
        replayCommand: 'node scripts/verify-catches.mjs',
      },
      recentRefusals,
      recentDangerCatches,
    };
    proofCache = { at: nowMs, body };
    return body;
  });

  /**
   * The calibration table: for each measured feature at a point after launch, outcome rates by bucket. Thresholds are
   * refit from this (scripts/calibrate.ts prints it as a report).
   */
  app.get<{ Querystring: { at?: string; horizon?: string; target?: string } }>('/v1/memory/calibration', async (req, reply) => {
    if (!memoryReadLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many requests; slow down.' });
    return calibration(store, Number(req.query.at ?? 3600), req.query.horizon === '1h' ? '1h' : '24h', req.query.target === 'outcome' ? 'outcome' : 'halved');
  });
}

export const BUCKETS: Record<string, number[]> = {
  top10: [0.1, 0.2, 0.3, 0.5], largest: [0.05, 0.1, 0.2], devHeld: [0.01, 0.05, 0.1, 0.2], devSold: [0.01, 0.05, 0.2],
  cohortBought: [0.1, 0.2, 0.3, 0.5], cohortHeld: [0.05, 0.1, 0.15, 0.3], snipersBought: [0.02, 0.05, 0.1, 0.2, 0.3], snipersHeld: [0.02, 0.05, 0.1, 0.15, 0.25],
  snipers: [1, 3, 5, 10], buyers: [3, 10, 30, 100], peakMultiple: [2, 5, 10, 50], transferred: [0.01, 0.05, 0.1],
};

/**
 * target 'halved' (default): bad means the price at the feature point (`at`: 5 minutes or an hour in) had halved by the
 * horizon (24 h): a buyer then lost half. EKO's Robinhood Chain thresholds were fitted on the same kind of measure. target 'outcome': bad means rugged, honeypot or dumped (on Elysium most
 * traded launches are flipped within the hour, so this one says little on its own).
 */
export function calibration(store: HistoryStore, at: number, horizon: '1h' | '24h', target: 'halved' | 'outcome' = 'halved') {
  const rows = store.query<{ data: string; outcome: string; detail: string }>(`SELECT f.data, o.outcome, o.detail FROM features f JOIN outcomes o ON o.token = f.token AND o.horizon = ? WHERE f.at_sec = ?`, horizon, at)
    .map(r => ({ f: JSON.parse(r.data) as Record<string, number | null>, d: JSON.parse(r.detail ?? '{}') as Record<string, number | null>, outcome: r.outcome }))
    .filter(r => target === 'outcome' || typeof r.d[`halvedFrom${at}`] === 'number')
    .map(r => ({ ...r, bad: target === 'outcome' ? BAD.has(r.outcome) : r.d[`halvedFrom${at}`] === 1 }));
  const base = rows.length ? rows.filter(r => r.bad).length / rows.length : null;
  const features = Object.fromEntries(Object.entries(BUCKETS).map(([name, edges]) => {
    const bounds = [-Infinity, ...edges, Infinity];
    return [name, bounds.slice(0, -1).map((lo, i) => {
      const hi = bounds[i + 1]!, inBucket = rows.filter(r => typeof r.f[name] === 'number' && r.f[name]! >= lo && r.f[name]! < hi);
      return { from: Number.isFinite(lo) ? lo : null, to: Number.isFinite(hi) ? hi : null, n: inBucket.length,
        badRate: inBucket.length ? Math.round((inBucket.filter(r => r.bad).length / inBucket.length) * 1000) / 1000 : null };
    })];
  }));
  return { at, horizon, target, samples: rows.length, baseBadRate: base === null ? null : Math.round(base * 1000) / 1000,
    outcomes: rows.reduce<Record<string, number>>((o, r) => { o[r.outcome] = (o[r.outcome] ?? 0) + 1; return o; }, {}), features };
}
