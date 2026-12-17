import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { CoinState, Tracker } from './tracker.js';
import type { DayTally, SavedProbe } from './probe-snapshot.js';

/**
 * Incremental SQLite WAL persistence for the edge's live tracker coins, cached probes, and last synced block cursor.
 *
 * Unlike the legacy full-file JSON snapshots (columns.json / probes.json) which re-serialized all ~1,200 coins every
 * minute, this store tracks a lightweight stamp per coin and probe and only upserts rows that actually changed, inside
 * a single SQLite WAL transaction. Saving `cursor` alongside the coins also lets a restart resume from the last saved
 * block (minus a small safety overlap) instead of replaying a full hour of chain logs on every deploy.
 */
const coinReplacer = (_: string, v: unknown) => typeof v === 'bigint' ? { $n: v.toString() } : v;
const coinReviver = (_: string, v: unknown) =>
  v && typeof v === 'object' && '$n' in v && Object.keys(v).length === 1 ? BigInt((v as { $n: string }).$n) : v;

function probeReplacer(this: Record<string, unknown>, key: string, v: unknown) {
  const raw = this[key];
  if (raw instanceof Date) return { $d: Number.isNaN(raw.getTime()) ? null : raw.toISOString() };
  return typeof v === 'bigint' ? { $n: v.toString() } : v;
}
function probeReviver(_: string, v: unknown) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const keys = Object.keys(v);
  if (keys.length !== 1) return v;
  const o = v as { $n?: unknown; $d?: unknown };
  if (typeof o.$n === 'string' && /^-?\d+$/.test(o.$n)) return BigInt(o.$n);
  if ('$d' in o) return typeof o.$d === 'string' ? new Date(o.$d) : new Date(NaN);
  return v;
}

export function coinStamp(c: CoinState): string {
  const lastTrade = c.trades.at(-1);
  const lastFlow = c.flows.at(-1);
  return [
    c.trades.length,
    c.flows.length,
    c.graduated ? 1 : 0,
    c.graduatedTs ?? 0,
    c.name ?? '',
    c.symbol ?? '',
    c.decimals ?? '',
    c.longModule ?? '',
    c.firstScanSec ?? '',
    c.curve ? `${c.curve.realQuoteReserve}:${c.curve.realTokenReserve}` : '',
    lastTrade ? `${lastTrade.block}:${lastTrade.tx}` : '',
    lastFlow ? `${lastFlow.block}:${lastFlow.tx}` : '',
  ].join('|');
}

export function probeStamp(p: SavedProbe): string {
  return `${p.trades}|${p.probe.at}|${p.probe.block}|${Object.keys(p.probe.tips).length}`;
}

export interface ProbeSource {
  savedProbes(): SavedProbe[];
  today?(): DayTally;
}

export class EdgeSnapshotDb {
  private readonly st: Record<string, StatementSync>;
  private readonly coinStamps = new Map<string, string>();
  private readonly probeStamps = new Map<string, string>();
  private lastCursor: bigint | null = null;
  private lastDayJson = '';
  loadedDay: DayTally | null = null;

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS edge_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edge_coins(token TEXT PRIMARY KEY, stamp TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edge_probes(token TEXT PRIMARY KEY, stamp TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    const p = (sql: string) => this.db.prepare(sql);
    this.st = {
      getState: p('SELECT value FROM edge_state WHERE key=?'),
      setState: p('INSERT INTO edge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
      allCoins: p('SELECT token, stamp, data FROM edge_coins'),
      upsertCoin: p('INSERT INTO edge_coins(token,stamp,updated_at,data) VALUES(?,?,?,?) ON CONFLICT(token) DO UPDATE SET stamp=excluded.stamp, updated_at=excluded.updated_at, data=excluded.data'),
      deleteCoin: p('DELETE FROM edge_coins WHERE token=?'),
      allProbes: p('SELECT token, stamp, data FROM edge_probes'),
      upsertProbe: p('INSERT INTO edge_probes(token,stamp,updated_at,data) VALUES(?,?,?,?) ON CONFLICT(token) DO UPDATE SET stamp=excluded.stamp, updated_at=excluded.updated_at, data=excluded.data'),
      deleteProbe: p('DELETE FROM edge_probes WHERE token=?'),
    };
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  /** Load saved coins and the last persisted chain cursor from SQLite WAL. */
  loadCoins(): { coins: CoinState[]; cursor: bigint | null } {
    const coins: CoinState[] = [];
    this.coinStamps.clear();
    const rows = this.st.allCoins!.all() as { token: string; stamp: string; data: string }[];
    for (const row of rows) {
      try {
        const coin = JSON.parse(row.data, coinReviver) as CoinState;
        if (coin && typeof coin.token === 'string') {
          coins.push(coin);
          this.coinStamps.set(row.token.toLowerCase(), row.stamp);
        }
      } catch { /* skip corrupt row */ }
    }
    const rawCursor = (this.st.getState!.get('cursor') as { value: string } | undefined)?.value;
    const cursor = rawCursor && /^\d+$/.test(rawCursor) ? BigInt(rawCursor) : null;
    this.lastCursor = cursor;
    return { coins, cursor };
  }

  /** Load saved probes and day tally from SQLite WAL. */
  loadProbes(tracked?: ReadonlySet<string>, nowMs = Date.now()): SavedProbe[] {
    const out: SavedProbe[] = [];
    this.probeStamps.clear();
    const rows = this.st.allProbes!.all() as { token: string; stamp: string; data: string }[];
    for (const row of rows) {
      try {
        const saved = JSON.parse(row.data, probeReviver) as SavedProbe;
        if (!saved || typeof saved.token !== 'string' || !saved.probe?.at) continue;
        const k = saved.token.toLowerCase();
        this.probeStamps.set(k, row.stamp);
        if (tracked && !tracked.has(k)) continue;
        if (Date.parse(saved.probe.at) > nowMs + 60_000) continue;
        out.push(saved);
      } catch { /* skip corrupt row */ }
    }
    const rawDay = (this.st.getState!.get('probe_day') as { value: string } | undefined)?.value;
    if (rawDay) {
      try {
        const d = JSON.parse(rawDay) as DayTally;
        if (d && typeof d.day === 'string' && Number.isSafeInteger(d.assessed) && Number.isSafeInteger(d.honeypotsRefused)) {
          this.loadedDay = d;
          this.lastDayJson = rawDay;
        }
      } catch { /* ignore malformed day */ }
    }
    return out;
  }

  /** Flush only changed/new coins, pruned deletions, and the current cursor into SQLite WAL. */
  saveCoins(tracker: Tracker, nowSec = Math.floor(Date.now() / 1000)): { written: number; deleted: number; total: number } {
    const dirty: { key: string; stamp: string; data: string }[] = [];
    const aliveKeys = new Set<string>();
    for (const [rawKey, coin] of tracker.coins) {
      const key = rawKey.toLowerCase();
      aliveKeys.add(key);
      const stamp = coinStamp(coin);
      if (this.coinStamps.get(key) === stamp) continue;
      dirty.push({ key, stamp, data: JSON.stringify(coin, coinReplacer) });
    }
    const removed: string[] = [];
    for (const key of this.coinStamps.keys()) if (!aliveKeys.has(key)) removed.push(key);
    const cursorChanged = tracker.cursor > 0n && tracker.cursor !== this.lastCursor;
    if (!dirty.length && !removed.length && !cursorChanged) return { written: 0, deleted: 0, total: aliveKeys.size };
    this.tx(() => {
      for (const item of dirty) {
        this.st.upsertCoin!.run(item.key, item.stamp, nowSec, item.data);
        this.coinStamps.set(item.key, item.stamp);
      }
      for (const key of removed) {
        this.st.deleteCoin!.run(key);
        this.coinStamps.delete(key);
      }
      if (cursorChanged) {
        this.st.setState!.run('cursor', tracker.cursor.toString());
        this.lastCursor = tracker.cursor;
      }
    });
    return { written: dirty.length, deleted: removed.length, total: aliveKeys.size };
  }

  /** Flush only changed/new probes, pruned probe deletions, and the day tally into SQLite WAL. */
  saveProbes(source: ProbeSource, nowSec = Math.floor(Date.now() / 1000)): { written: number; deleted: number; total: number } {
    const probes = source.savedProbes();
    const dirty: { key: string; stamp: string; data: string }[] = [];
    const aliveKeys = new Set<string>();
    for (const entry of probes) {
      const key = entry.token.toLowerCase();
      aliveKeys.add(key);
      const stamp = probeStamp(entry);
      if (this.probeStamps.get(key) === stamp) continue;
      dirty.push({ key, stamp, data: JSON.stringify({ token: key, trades: entry.trades, probe: entry.probe }, probeReplacer) });
    }
    const removed: string[] = [];
    for (const key of this.probeStamps.keys()) if (!aliveKeys.has(key)) removed.push(key);
    const day = source.today?.();
    const dayJson = day ? JSON.stringify({ day: day.day, assessed: day.assessed, honeypotsRefused: day.honeypotsRefused }) : '';
    const dayChanged = !!dayJson && dayJson !== this.lastDayJson;
    if (!dirty.length && !removed.length && !dayChanged) return { written: 0, deleted: 0, total: aliveKeys.size };
    this.tx(() => {
      for (const item of dirty) {
        this.st.upsertProbe!.run(item.key, item.stamp, nowSec, item.data);
        this.probeStamps.set(item.key, item.stamp);
      }
      for (const key of removed) {
        this.st.deleteProbe!.run(key);
        this.probeStamps.delete(key);
      }
      if (dayChanged) {
        this.st.setState!.run('probe_day', dayJson);
        this.lastDayJson = dayJson;
      }
    });
    return { written: dirty.length, deleted: removed.length, total: aliveKeys.size };
  }

  /** Cooperative async flush: yields to the HTTP event loop between coins and commits in small micro-batches
   *  so active coins with thousands of flows never stall live /v1/me, quote, or order requests. */
  async saveCoinsAsync(tracker: Tracker, nowSec = Math.floor(Date.now() / 1000)): Promise<{ written: number; deleted: number; total: number }> {
    const yieldTick = () => new Promise<void>(r => setImmediate(r));
    const entries = [...tracker.coins.entries()];
    const aliveKeys = new Set<string>();
    const toWrite: { key: string; stamp: string; coin: CoinState }[] = [];
    for (const [rawKey, coin] of entries) {
      const key = rawKey.toLowerCase();
      aliveKeys.add(key);
      const stamp = coinStamp(coin);
      if (this.coinStamps.get(key) === stamp) continue;
      toWrite.push({ key, stamp, coin });
    }
    const removed: string[] = [];
    for (const key of this.coinStamps.keys()) if (!aliveKeys.has(key)) removed.push(key);
    const cursor = tracker.cursor;
    const cursorChanged = cursor > 0n && cursor !== this.lastCursor;
    if (!toWrite.length && !removed.length && !cursorChanged) return { written: 0, deleted: 0, total: aliveKeys.size };

    let written = 0;
    const BATCH = 4;
    for (let i = 0; i < toWrite.length; i += BATCH) {
      const slice = toWrite.slice(i, i + BATCH);
      const serialized: { key: string; stamp: string; data: string }[] = [];
      for (const item of slice) {
        await yieldTick();
        serialized.push({ key: item.key, stamp: item.stamp, data: JSON.stringify(item.coin, coinReplacer) });
      }
      await yieldTick();
      this.tx(() => {
        for (const item of serialized) {
          this.st.upsertCoin!.run(item.key, item.stamp, nowSec, item.data);
          this.coinStamps.set(item.key, item.stamp);
          written++;
        }
      });
    }
    if (removed.length || cursorChanged) {
      await yieldTick();
      this.tx(() => {
        for (const key of removed) {
          this.st.deleteCoin!.run(key);
          this.coinStamps.delete(key);
        }
        if (cursorChanged) {
          this.st.setState!.run('cursor', cursor.toString());
          this.lastCursor = cursor;
        }
      });
    }
    return { written, deleted: removed.length, total: aliveKeys.size };
  }

  /** Cooperative async probe flush: yields between batches so HTTP traffic never pauses. */
  async saveProbesAsync(source: ProbeSource, nowSec = Math.floor(Date.now() / 1000)): Promise<{ written: number; deleted: number; total: number }> {
    const yieldTick = () => new Promise<void>(r => setImmediate(r));
    await yieldTick();
    const probes = source.savedProbes();
    const aliveKeys = new Set<string>();
    const toWrite: { key: string; stamp: string; entry: SavedProbe }[] = [];
    for (const entry of probes) {
      const key = entry.token.toLowerCase();
      aliveKeys.add(key);
      const stamp = probeStamp(entry);
      if (this.probeStamps.get(key) === stamp) continue;
      toWrite.push({ key, stamp, entry });
    }
    const removed: string[] = [];
    for (const key of this.probeStamps.keys()) if (!aliveKeys.has(key)) removed.push(key);
    const day = source.today?.();
    const dayJson = day ? JSON.stringify({ day: day.day, assessed: day.assessed, honeypotsRefused: day.honeypotsRefused }) : '';
    const dayChanged = !!dayJson && dayJson !== this.lastDayJson;
    if (!toWrite.length && !removed.length && !dayChanged) return { written: 0, deleted: 0, total: aliveKeys.size };

    let written = 0;
    const BATCH = 10;
    for (let i = 0; i < toWrite.length; i += BATCH) {
      await yieldTick();
      const serialized = toWrite.slice(i, i + BATCH).map(item => ({
        key: item.key,
        stamp: item.stamp,
        data: JSON.stringify({ token: item.key, trades: item.entry.trades, probe: item.entry.probe }, probeReplacer),
      }));
      await yieldTick();
      this.tx(() => {
        for (const item of serialized) {
          this.st.upsertProbe!.run(item.key, item.stamp, nowSec, item.data);
          this.probeStamps.set(item.key, item.stamp);
          written++;
        }
      });
    }
    if (removed.length || dayChanged) {
      await yieldTick();
      this.tx(() => {
        for (const key of removed) {
          this.st.deleteProbe!.run(key);
          this.probeStamps.delete(key);
        }
        if (dayChanged) {
          this.st.setState!.run('probe_day', dayJson);
          this.lastDayJson = dayJson;
        }
      });
    }
    return { written, deleted: removed.length, total: aliveKeys.size };
  }
}
