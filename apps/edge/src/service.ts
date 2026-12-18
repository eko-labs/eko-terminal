import { getAddress, isAddress } from 'viem';
import type { ElysiumRegistry } from '@eko/chain';
import { judge, probeCapturedInEarlyWindow, readNames, sellCheckOutstanding, type Assessment, type Probed } from './assess.js';
import { chainOf } from './chains/elysium/index.js';
import type { ChainAdapter } from './chains/types.js';
import type { NativeUsd } from './hype.js';
import type { CoinState, Rpc, Tracker } from './tracker.js';
import type { HistoryStore, Refusal } from './history.js';
import type { Historian } from './historian.js';
import type { FunderTracer } from './funders.js';
import { FEATURE_POINTS, HORIZON_SEC } from './outcomes.js';
import type { ViewContext } from './views.js';
import { rankCoins } from './rank.js';
import { activityKey, usdBucket } from './memo.js';
import type { DayTally, SavedProbe } from './probe-snapshot.js';
import { countSmartBuyersByCoin } from './smart-wallets.js';
import { holderQualitySummary } from './holder-quality.js';
import { positions as positionsOf } from './positions.js';

export interface EdgeOptions {
  /** Re-check a coin no more often than this (default 10 minutes; the first check runs as soon as it launches). */
  recheckSec?: number;
  /** Checks in flight at once (each is two eth_calls). */
  concurrency?: number;
  now?: () => number;
  imageOf?: (address: string) => string | undefined;
  log?: (event: string, fields: Record<string, unknown>) => void;
  /** EKO's memory: launches, verdicts, outcomes and funders. Without it the edge is stateless (no deployer history). */
  memory?: { store: HistoryStore; historian: Historian; funders?: FunderTracer };
}

/** A probe taken inside an early-buy window (Montra, taxlaunch, Pons, long.xyz) whose window has since ended. */
export const earlyEnded = (p: Probed, nowMs: number) => {
  if (!probeCapturedInEarlyWindow(p as Probed & { pons?: { antiSnipe: unknown } | null })) return false;
  const until = p.config?.earlyBuyFeeUntil ?? p.earlyUntil;
  const ponsAntiSnipe = (p as { pons?: { antiSnipe?: { endsInSec?: number } | null } }).pons?.antiSnipe;
  const ponsUntil = ponsAntiSnipe ? Date.parse(p.at) / 1000 + Math.max(1, ponsAntiSnipe.endsInSec ?? 0) + 2 : undefined;
  const effectiveUntil = until !== undefined && ponsUntil !== undefined ? Math.max(until, ponsUntil) : (until ?? ponsUntil);
  return effectiveUntil !== undefined && effectiveUntil <= nowMs / 1000;
};

/** When a live coin is measured: features at five minutes and an hour (with the 1 h outcome), the 24 h outcome a minute late. */
const MEASURE_AT = [FEATURE_POINTS[0], Math.max(FEATURE_POINTS[1], HORIZON_SEC['1h']), HORIZON_SEC['24h'] + 60];

/** The sell check behind a honeypot refusal (a Danger honeypot match on a post-snipe probe whose sell failed), as it ran. */
export function refusalOf(a: Pick<Assessment, 'matches' | 'probe'> & Partial<Pick<Assessment, 'antiSnipe'>>): Refusal | null {
  const p = a.probe;
  if (!p || p.status !== 'sell_failed' || a.antiSnipe || !a.matches.some(m => m.id === 'honeypot' && m.level === 'danger')) return null;
  return { method: p.method, routeId: p.routeId, block: p.block, sizeWei: p.sizeWei, status: p.status, reason: p.reason,
    spentWei: p.spentWei, returnedWei: p.returnedWei, exitCostPct: p.exitCostPct, revert: p.revert };
}

/**
 * The edge's state: the tracker, the cached probes (the only paid part of a check), and a small queue that probes new
 * launches first. Verdicts are recomputed from each coin's transfers whenever it trades, without another RPC call.
 * Requests for a coin page also enqueue (and await) a probe when the cached one is stale.
 */
export class Edge {
  readonly probes = new Map<string, Probed>();
  private readonly judged = new Map<string, { key: string; a: Assessment }>();
  private readonly inFlight = new Map<string, Promise<Assessment | null>>();
  private readonly discoverInFlight = new Map<string, Promise<CoinState | undefined>>();
  private readonly discoverMiss = new Map<string, number>();
  private readonly discoverAt: number[] = [];
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private running = 0;
  /** Per coin: when a failed check may be retried, and how many failed in a row (backoff doubles to 30 minutes). */
  private readonly failed = new Map<string, { until: number; n: number }>();
  /** Per coin: its trade count when last probed (a coin nobody traded since needs no scheduled re-check). Kept with the
   *  probe across restarts (probe-snapshot.ts). */
  private readonly probedTrades = new Map<string, number>();
  /** All checks wait until then after the RPC provider reports its quota spent. */
  private pausedUntil = 0;
  /** `probesRestored`: checks put back from the probe snapshot at start (restoreProbes). */
  readonly counters = { assessed: 0, honeypotsRefused: 0, failures: 0, probesRestored: 0, startedAt: new Date().toISOString() };
  /** Checks taken and honeypots newly refused on the current UTC day: Radar's "Scanned today" and "Honeypots refused".
   *  Kept across restarts in the probe snapshot (restoreDay), so a deploy no longer drops them to zero. */
  private day: DayTally = { day: '', assessed: 0, honeypotsRefused: 0 };
  today(): DayTally {
    const d = new Date(this.opts.now()).toISOString().slice(0, 10);
    if (this.day.day !== d) this.day = { day: d, assessed: 0, honeypotsRefused: 0 };
    return this.day;
  }
  /** Add the tally saved before a restart, if it was taken on this same UTC day. */
  restoreDay(saved: DayTally | null): void {
    if (!saved) return;
    const t = this.today();
    if (saved.day === t.day) { t.assessed += saved.assessed; t.honeypotsRefused += saved.honeypotsRefused; }
  }
  private readonly opts: Required<Omit<EdgeOptions, 'log' | 'memory' | 'imageOf'>> & Pick<EdgeOptions, 'log' | 'memory' | 'imageOf'>;
  /** Per live coin, how many of MEASURE_AT have been recorded. */
  private readonly measured = new Map<string, number>();

  /** The deployment's chain: its checks, trading, profile and text (chains/types.ts). */
  readonly chain: ChainAdapter;
  constructor(readonly tracker: Tracker, private readonly rpc: Rpc, chain: ChainAdapter | ElysiumRegistry, readonly hype: NativeUsd, options: EdgeOptions = {}) {
    this.chain = chainOf(chain);
    this.opts = { recheckSec: options.recheckSec ?? 600, concurrency: options.concurrency ?? 2, now: options.now ?? (() => Date.now()), log: options.log, memory: options.memory, imageOf: options.imageOf };
  }

  private smartCountsCache: { atMs: number; counts: Map<string, number> } | null = null;
  private smartBuyerCount(token: string): number | undefined {
    const nowMs = this.opts.now();
    if (!this.smartCountsCache || nowMs < this.smartCountsCache.atMs || nowMs - this.smartCountsCache.atMs >= 60_000) {
      const counts = countSmartBuyersByCoin(
        this.tracker.coins.values(),
        c => new Set(this.chain.excluded(c).map(a => a.toLowerCase())),
      );
      this.smartCountsCache = { atMs: nowMs, counts };
    }
    return this.smartCountsCache.counts.get(token.toLowerCase());
  }

  private readonly holderSummaryCache = new WeakMap<CoinState, { key: string; value: { realHolders: number; neverBoughtPct: number } | undefined }>();
  private holderQualityFor(token: string): { realHolders: number; neverBoughtPct: number } | undefined {
    const coin = this.tracker.coin(token);
    if (!coin || coin.flows.length === 0) return undefined;
    const key = `${activityKey(coin)}:${usdBucket(this.hype.latest)}`;
    const hit = this.holderSummaryCache.get(coin);
    if (hit?.key === key) return hit.value;
    const excluded = this.chain.excluded(coin);
    const book = positionsOf(coin, { excluded });
    const summary = holderQualitySummary(coin, book, { nativeUsd: this.hype.latest });
    const value = summary ? { realHolders: summary.realHolders, neverBoughtPct: summary.neverBoughtPct } : undefined;
    this.holderSummaryCache.set(coin, { key, value });
    return value;
  }

  ctx(): ViewContext { return { nowSec: Math.floor(this.opts.now() / 1000), head: Number(this.tracker.head), hypeUsd: this.hype.latest, openMcapHype: this.tracker.openMcapHype,
    native: this.chain.profile.native, nearGradBps: this.chain.profile.nearGradBps, imageOf: this.opts.imageOf,
    smartBuyersOf: (token: string) => this.smartBuyerCount(token),
    holderQualityOf: (token: string) => this.holderQualityFor(token) }; }
  /** Reuse the verdict while its probe, activity, native/USD price bucket and time bucket hold. */
  assessment(token: string): Assessment | undefined {
    const k = token.toLowerCase(), probed = this.probes.get(k), coin = this.tracker.coins.get(k);
    if (!probed || !coin) return undefined;
    // Time-based checks matter most in a coin's first hour: past it, a verdict is recomputed every 10 minutes at most.
    const ctx = this.ctx(), bucket = ctx.nowSec - coin.ts < 3600 ? 60 : 600;
    const memo = `${probed.at}:${activityKey(coin)}:${usdBucket(ctx.hypeUsd)}:${Math.floor(ctx.nowSec / bucket)}`;
    const hit = this.judged.get(k);
    if (hit?.key === memo) return hit.a;
    const store = this.opts.memory?.store;
    const a = judge(coin, probed, { chain: this.chain, hypeUsd: ctx.hypeUsd, nowSec: ctx.nowSec, head: ctx.head,
      ...(store ? { history: store.historyFor(coin.creator, coin.ts), funders: (w: string) => store.attributedFunder(w) } : {}) });
    this.judged.set(k, { key: memo, a });
    return a;
  }
  /** Coins with at least one probe. */
  get assessedCount() { return this.probes.size; }

  private stale(token: string) {
    const k = token.toLowerCase(), p = this.probes.get(k);
    if (!p) return true;
    if (this.opts.now() / 1000 - Date.parse(p.at) / 1000 > this.opts.recheckSec) return true;
    // A probe that could not run, or one taken inside Montra's early-buy window, is retried once it can say more.
    return sellCheckOutstanding(p) || earlyEnded(p, this.opts.now());
  }

  /**
   * Whether the background scheduler should check a coin: never checked, a probe that could not run, Montra's early-buy
   * window just ended, or the time-based recheck for a coin that traded since its last probe (a dead coin keeps its
   * probe; a coin page still asks for a fresh one). Failed checks wait out their backoff.
   */
  private due(token: string, nowMs: number) {
    const k = token.toLowerCase(), f = this.failed.get(k);
    if (f && f.until > nowMs) return false;
    if (!this.stale(k)) return false;
    const p = this.probes.get(k), coin = this.tracker.coins.get(k);
    if (!p || sellCheckOutstanding(p)) return true;
    if (earlyEnded(p, nowMs)) return true;
    // More trades than at the probe: it traded since. Fewer happens only while a restart replays the coin's last hour
    // (Tracker.restore takes those trades out until the replay brings them back): nothing new yet.
    return !!coin && coin.trades.length > (this.probedTrades.get(k) ?? 0);
  }

  /**
   * Queue every tracked coin that needs a check and re-sort the whole queue each round: coins with no verdict yet (never
   * checked, or the sell test still owed) first, then the rest, each in the radar list's order (rank.ts: the last
   * hour's volume, then the newest launch), so the list's first page is refreshed first. After a restart without saved
   * probes every followed coin is due at once (hundreds on Robinhood Chain).
   */
  schedule() {
    const nowMs = this.opts.now();
    const ranked = rankCoins([...this.tracker.coins.values()].filter(c => !this.inFlight.has(c.token.toLowerCase()) && this.due(c.token, nowMs)), Math.floor(nowMs / 1000));
    const unjudged = (c: CoinState) => { const p = this.probes.get(c.token.toLowerCase()); return !p || sellCheckOutstanding(p) || earlyEnded(p, nowMs); };
    const due = [...ranked.filter(unjudged), ...ranked.filter(c => !unjudged(c))].map(c => c.token.toLowerCase());
    this.queue.splice(0, this.queue.length, ...due);
    this.queued.clear(); for (const k of due) this.queued.add(k);
    this.pump();
  }

  private pump() {
    if (this.opts.now() < this.pausedUntil) return;
    while (this.running < this.opts.concurrency && this.queue.length) {
      const token = this.queue.shift()!;
      this.queued.delete(token);
      const coin = this.tracker.coins.get(token);
      if (!coin || !this.due(token, this.opts.now())) continue;
      this.running++;
      void this.check(coin).finally(() => { this.running--; this.pump(); });
    }
  }

  /** One more miss for this coin: the next try waits 1, 2, 4… minutes, at most 30. */
  private backOff(key: string, nowMs: number) {
    const n = (this.failed.get(key)?.n ?? 0) + 1;
    this.failed.set(key, { until: nowMs + Math.min(30 * 60_000, 60_000 * 2 ** (n - 1)), n });
  }

  /** Check one coin now (deduplicated with any check already running for it). */
  check(coin: CoinState): Promise<Assessment | null> {
    const key = coin.token.toLowerCase();
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const job = (async () => {
      try {
        const prior = this.assessment(key);
        const probed = await this.chain.probe(coin, this.tracker.head, { rpc: this.rpc, hypeUsd: () => this.hype.latest, now: this.opts.now },
          this.probes.get(key)?.tips);
        this.probes.set(key, probed); this.counters.assessed++; this.today().assessed++;
        if (coin.firstScanSec === undefined) { const at = Date.parse(probed.at) / 1000; coin.firstScanSec = at - coin.ts <= 3600 ? at : -1; }
        this.probedTrades.set(key, coin.trades.length);
        // A check whose sell test could not run is due again at once (stale), so it waits out the failure backoff
        // instead: retrying it every tick spent the paid RPC budget on the same unanswerable coins. A pool the test can
        // never run on is not a failure: it is rechecked on the usual schedule.
        if (sellCheckOutstanding(probed)) this.backOff(key, this.opts.now());
        else this.failed.delete(key);
        const a = this.assessment(key)!;
        this.remember(coin, a);
        const honeypot = (x?: Assessment) => !!x?.verdict.playbooks.some(m => m.id === 'honeypot' && m.level === 'danger');
        if (honeypot(a) && !honeypot(prior)) { this.counters.honeypotsRefused++; this.today().honeypotsRefused++; }
        return a;
      } catch (error) {
        this.counters.failures++;
        const message = String((error as Error).message), nowMs = this.opts.now();
        this.backOff(key, nowMs);
        // A spent quota or daily budget fails every check alike: stop asking for a minute instead of burning through the queue.
        if (/quota|budget_exhausted|rate limit|too many requests|429/i.test(message)) {
          if (this.pausedUntil < nowMs) this.opts.log?.('assess_paused', { sec: 60, error: message.slice(0, 120) });
          this.pausedUntil = Math.max(this.pausedUntil, nowMs + 60_000);
        } else this.opts.log?.('assess_failed', { coin: coin.token, error: message.slice(0, 160) });
        return null;
      } finally { this.inFlight.delete(key); }
    })();
    this.inFlight.set(key, job);
    return job;
  }

  /** Record the verdict, and ask who funded the deployer and (on a coin people trade) the first minute's buyers. */
  private remember(coin: CoinState, a: Assessment) {
    const m = this.opts.memory;
    if (!m) return;
    try {
      m.store.recordLaunch({ token: coin.token, launchpad: coin.launchpad, deployer: coin.creator, poolId: coin.poolId, createdBlock: coin.block, createdTs: coin.ts, tx: coin.tx,
        name: a.name || coin.name, symbol: a.symbol || coin.symbol, supply: coin.supply.toString() });
      if (coin.trades.length > 0) m.store.setSwaps(coin.token, coin.trades.length);
      m.store.recordVerdict(coin.token, a.verdict.level, a.matches.map(x => ({ id: x.id, level: x.level })), Math.floor(Date.parse(a.at) / 1000), 'live', refusalOf(a));
      const early = coin.trades.length >= 3 ? a.stats.earlyBuyers.filter(b => !b.deployer).slice(0, 40).map(b => b.wallet) : [];
      m.funders?.want([coin.creator, ...early]);
    } catch (error) { this.opts.log?.('memory_failed', { coin: coin.token, error: String((error as Error).message).slice(0, 160) }); }
  }

  /** Record each live coin's features and outcomes as their times pass (cheap: no RPC). */
  settle() {
    const m = this.opts.memory;
    if (!m) return;
    const nowSec = Math.floor(this.opts.now() / 1000);
    for (const coin of this.tracker.coins.values()) {
      const key = coin.token.toLowerCase(), done = this.measured.get(key) ?? 0, due = MEASURE_AT.filter(at => nowSec - coin.ts >= at).length;
      if (due <= done) continue;
      this.measured.set(key, due);
      try { m.historian.measure(coin, 'live', this.probes.get(key)?.tips ?? {}, nowSec); }
      catch (error) { this.opts.log?.('measure_failed', { coin: coin.token, error: String((error as Error).message).slice(0, 160) }); }
    }
  }

  /** For a coin page: the cached check if fresh, otherwise a new one (bounded wait). */
  async fresh(coin: CoinState, waitMs = 8000): Promise<Assessment | undefined> {
    if (!this.stale(coin.token)) return this.assessment(coin.token);
    // Page views wait out the same RPC pause and per-coin backoff as the scheduler: requests cannot force extra RPC work.
    const nowMs = this.opts.now(), f = this.failed.get(coin.token.toLowerCase());
    if (nowMs < this.pausedUntil || (f && f.until > nowMs)) return this.assessment(coin.token);
    const job = this.check(coin);
    const timeout = new Promise<null>(resolve => setTimeout(resolve, waitMs, null));
    return (await Promise.race([job, timeout])) ?? this.assessment(coin.token);
  }

  /**
   * Look up a coin in live memory, or discover it on-chain on demand when the chain adapter supports discovery.
   * Coalesces concurrent requests per address, negative-caches misses for 5 min, and enforces a global outbound budget.
   */
  async resolveCoin(address: string, waitMs = 15_000): Promise<CoinState | undefined> {
    if (!isAddress(address, { strict: false })) return undefined;
    const existing = this.tracker.coin(address);
    if (existing) return existing;
    if (!this.chain.discover || this.tracker.head === 0n) return undefined;
    const key = address.toLowerCase();
    const pending = this.discoverInFlight.get(key);
    if (pending) return pending;
    const nowMs = this.opts.now();
    if (nowMs < this.pausedUntil) return undefined;
    const missUntil = this.discoverMiss.get(key);
    if (missUntil && missUntil > nowMs) return undefined;
    if (missUntil) this.discoverMiss.delete(key);

    while (this.discoverAt.length && nowMs - this.discoverAt[0]! >= 60_000) this.discoverAt.shift();
    if (this.discoverAt.length >= 30) return undefined;
    this.discoverAt.push(nowMs);

    const discover = this.chain.discover;
    const job = (async (): Promise<CoinState | undefined> => {
      try {
        const nowSec = Math.floor(this.opts.now() / 1000);
        const found = await Promise.race([
          discover(getAddress(key), this.tracker.head, {
            rpc: this.rpc,
            archiveRpc: this.tracker.archiveClient,
            nowSec,
            headTs: this.tracker.headTs || nowSec,
            blockTimeSec: this.chain.profile.blockTimeSec,
            maxTrades: this.tracker.maxTradesPerCoin,
            maxFlows: this.tracker.maxFlowsPerCoin,
          }),
          new Promise<'timeout'>(resolve => setTimeout(resolve, waitMs, 'timeout')),
        ]);
        if (found === 'timeout') return undefined;
        if (!found) {
          this.discoverMiss.set(key, this.opts.now() + 5 * 60_000);
          while (this.discoverMiss.size > 1_000) {
            const oldest = this.discoverMiss.keys().next().value;
            if (oldest !== undefined) this.discoverMiss.delete(oldest);
            else break;
          }
          return undefined;
        }
        this.discoverMiss.delete(key);
        const adopted = this.tracker.adopt(found);
        this.opts.log?.('coin_discovered', { token: adopted.token, symbol: adopted.symbol, launchpad: adopted.launchpad, trades: adopted.trades.length });
        return adopted;
      } catch (error) {
        this.opts.log?.('coin_discover_failed', { token: key, error: String((error as Error).message).slice(0, 160) });
        return undefined;
      } finally {
        this.discoverInFlight.delete(key);
      }
    })();
    this.discoverInFlight.set(key, job);
    return job;
  }

  private naming = false;
  private namesAfter = 0;
  /** Read names and symbols for up to `batch` coins that have none yet, in one multicall (30 s pause after a failure). */
  async name(batch = 60) {
    if (this.naming || this.opts.now() < this.namesAfter || this.opts.now() < this.pausedUntil) return;
    const todo = [...this.tracker.coins.values()].filter(c => c.name === null).sort((a, b) => b.ts - a.ts).slice(0, batch);
    if (!todo.length) return;
    this.naming = true;
    try {
      // At "latest": a name never changes, and an unpinned read can use the public RPC once the paid budget is spent.
      const names = await readNames(this.rpc, this.chain.multicall3, todo.map(c => c.token), 'latest');
      todo.forEach((c, i) => { c.name = names[i]?.name ?? ''; c.symbol = names[i]?.symbol ?? ''; });
    } catch (error) { this.namesAfter = this.opts.now() + 30_000; this.opts.log?.('names_failed', { error: String((error as Error).message).slice(0, 160) }); }
    finally { this.naming = false; }
  }

  /** Drop checks for coins the tracker has forgotten. */
  prune() {
    for (const key of this.probes.keys()) if (!this.tracker.coins.has(key)) { this.probes.delete(key); this.judged.delete(key); this.measured.delete(key); this.probedTrades.delete(key); this.warmTried.delete(key); }
    for (const key of this.failed.keys()) if (!this.tracker.coins.has(key)) this.failed.delete(key);
  }

  /**
   * Every cached check with the coin's trade count when it was taken, for the probe snapshot (probe-snapshot.ts): tracked
   * coins in the radar list's order, then checks restored for coins the start-up replay has not brought back yet.
   */
  savedProbes(): SavedProbe[] {
    const out: SavedProbe[] = [], seen = new Set<string>();
    const add = (k: string) => { const probe = this.probes.get(k); if (!probe || seen.has(k)) return; seen.add(k); out.push({ token: k, trades: this.probedTrades.get(k) ?? 0, probe }); };
    for (const c of rankCoins(this.tracker.coins.values(), Math.floor(this.opts.now() / 1000))) add(c.token.toLowerCase());
    for (const k of this.probes.keys()) add(k);
    return out;
  }

  /**
   * Put back checks saved before a restart (probe-snapshot.ts), before the server serves: a coin shows its last verdict
   * and score as soon as the tracker has it again, instead of "Still checking" until a new check lands. Each keeps its
   * real `at`, so one older than recheckSec is re-checked in the background as usual. A check already taken in this
   * process wins. Coins the tracker does not get back are dropped by the first prune() after the replay.
   */
  restoreProbes(saved: readonly SavedProbe[]): number {
    let n = 0;
    for (const s of saved) {
      const k = s.token.toLowerCase();
      if (this.probes.has(k)) continue;
      this.probes.set(k, s.probe); this.probedTrades.set(k, s.trades); n++;
    }
    this.counters.probesRestored += n;
    return n;
  }

  /** Coins warm() has tried to judge (once each: a judge that throws is not retried every tick). */
  private readonly warmTried = new Set<string>();
  /**
   * Judge coins with a cached check but no verdict yet, for at most `budgetMs` (no RPC). The counts over every coin
   * (cachedLevel: the radar's totals, alert filters) read the last verdict, which a check or a page view computes; a
   * restored check that needs no new one would otherwise count as pending until someone opened the coin.
   */
  warm(budgetMs = 50): number {
    const until = Date.now() + budgetMs;
    let n = 0;
    for (const k of this.probes.keys()) {
      if (Date.now() >= until) break;
      if (this.judged.has(k) || this.warmTried.has(k) || !this.tracker.coins.has(k)) continue;
      this.warmTried.add(k);
      try { this.assessment(k); n++; } catch (error) { this.opts.log?.('warm_failed', { coin: k, error: String((error as Error).message).slice(0, 160) }); }
    }
    return n;
  }

  /** The last computed assessment for a coin without recomputing playbooks (fast O(1) read for counts/totals). */
  cachedAssessment(token: string): Assessment | undefined {
    return this.judged.get(token.toLowerCase())?.a;
  }
  /** The level from the coin's last computed verdict, without recomputing it (for counts over every coin). */
  cachedLevel(token: string): string {
    return this.judged.get(token.toLowerCase())?.a.verdict.level ?? 'pending';
  }
  /** When the coin was first probed, in seconds (null before its first check). */
  probedAtSec(token: string): number | null {
    const p = this.probes.get(token.toLowerCase());
    return p ? Date.parse(p.at) / 1000 : null;
  }
}
