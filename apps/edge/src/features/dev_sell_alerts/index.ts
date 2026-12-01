import { getAddress, isAddress } from 'viem';
import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Alert } from '@eko/shared';
import { toUntrusted, UNTRUSTED_LIMITS } from '@eko/untrusted';
import { limiter } from '../../accounts.js';
import { tradeWallets } from '../../flow-stats.js';
import { activityKey, usdBucket } from '../../memo.js';
import type { Trade } from '../../market.js';
import { assertStorage, StorageFull } from '../../storage-guard.js';
import type { CoinState } from '../../tracker.js';
import type { Feature, FeatureContext } from '../index.js';
import { alertText, RULES, SellWindow, type Reason, type SellEvent, type SellGroup } from './events.js';
import { balancesOf, insiderSells, launchInsiders, linkedToDev, ROLE_ORDER, type FundingLookup, type InsiderRole, type InsiderSell } from '../../insiders.js';

/**
 * Dev sell alerts: an account is alerted in-site (the alerts drawer) the moment a coin's dev or its insiders sell, for
 * the coins it watches and the coins its signed-in wallet holds (from the coin's own transfers, as EKO follows them).
 * Insiders are named by insiders.ts; when sells add up to an alert, and its level, by events.ts. Each scan reads only
 * the trades that arrived since the last one: no chain reads.
 *
 * Both sources are on by default and each can be turned off per account (one row in EKO's history SQLite file, erased
 * with the account). Alerts are limited per account: one per coin and group (dev, or other insiders) per
 * COOLDOWN_SEC unless it grows from Monitor to Danger, and at most PER_HOUR in all.
 *
 * Telegram and push are not wired: the edge sends no alert of any kind there yet (accounts.ts answers 503 to Telegram
 * linking), so these alerts reach the drawer and the account's open sockets only.
 */
export const COOLDOWN_SEC = 600, PER_HOUR = 20, FRESH_SEC = 300, RECENT_PER_ACCOUNT = 20, COIN_ROWS = 20;
/** The coin page lists sells from 0.1% of supply (the alerts start at RULES.minSupplyShare). */
export const ROW_MIN_SHARE = 0.001;
/** How often the watchlists and account wallets are read again (and at once after a settings change). */
export const RELOAD_SEC = 30;
const TABLE = 'dev_sell_alerts_settings';

const SettingsSchema = z.object({ watched: z.boolean(), bags: z.boolean() });
export type DevSellSettings = z.infer<typeof SettingsSchema>;
const DEFAULTS: DevSellSettings = { watched: true, bags: true };

const fail = (reply: FastifyReply, status: number, error: string, message: string) => reply.code(status).send({ error, message });

export interface DevSellOptions { now?: () => number }

/** Set up the feature's table, scan and routes. Returns the parts tests drive directly. */
export function setup(ctx: FeatureContext, opts: DevSellOptions = {}) {
  const { app, edge, store, auth } = ctx;
  const now = opts.now ?? (() => Date.now() / 1000);
  const startedAt = now();
  const db = store?.db;
  db?.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}(account_id TEXT PRIMARY KEY, watched INTEGER NOT NULL, bags INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);

  const funding: FundingLookup | undefined = store ? (w) => {
    const f = store.funder(w);
    return f ? { funder: f.funder, fundedTs: f.fundedTs, hub: f.funder ? store.isHub(f.funder) : false } : undefined;
  } : undefined;
  const options = (coin: CoinState) => ({ excluded: edge.chain.excluded(coin), sniperBlocks: edge.chain.profile.sniperBlocks,
    bundle: edge.chain.profile.playbooks.bundle_dump, ...(funding ? { funding } : {}) });

  // The launch window's insiders per coin: recomputed while the coin is young (every change), then once a minute, and
  // kept as found once the coin's earliest trades have been trimmed from memory.
  const launchMemo = new WeakMap<CoinState, { key: string; roles: Map<string, Set<InsiderRole>> }>();
  const launchRoles = (coin: CoinState) => {
    const hit = launchMemo.get(coin), t = now(), span = Math.max(edge.chain.profile.sniperBlocks, edge.chain.profile.playbooks.bundle_dump.firstBlocks);
    if (hit && (coin.trades[0]?.block ?? Infinity) > coin.block + span) return hit.roles;
    const key = t - coin.ts < 600 ? `${coin.trades.length}:${coin.flows.length}` : String(Math.floor(t / 60));
    if (hit?.key === key) return hit.roles;
    const roles = launchInsiders(coin, options(coin));
    launchMemo.set(coin, { key, roles });
    return roles;
  };
  const rolesFor = (coin: CoinState) => {
    const launch = launchRoles(coin), linked = new Map<string, boolean>();
    return (wallet: string): InsiderRole[] => {
      const w = wallet.toLowerCase(), r = new Set(launch.get(w) ?? []);
      if (!r.has('dev')) {
        if (!linked.has(w)) linked.set(w, linkedToDev(coin, w, funding));
        if (linked.get(w)) r.add('linked');
      }
      return ROLE_ORDER.filter(x => r.has(x));
    };
  };

  // Who gets a coin's alerts: accounts watching it, and accounts whose wallet holds it (each source as the account set it).
  let watchers = new Map<string, Set<string>>(), holders = new Map<string, string>(), walletOf = new Map<string, string>(), loadedAt = -Infinity;
  const reload = () => {
    loadedAt = now();
    if (!db) return;
    try {
      const w = new Map<string, Set<string>>();
      for (const r of db.prepare(`SELECT w.account_id AS a, w.target AS t FROM watch w LEFT JOIN ${TABLE} s ON s.account_id = w.account_id
        WHERE w.kind = 'coin' AND coalesce(s.watched, 1) = 1`).all() as { a: string; t: string }[]) w.set(r.t, (w.get(r.t) ?? new Set()).add(r.a));
      const h = new Map<string, string>(), all = new Map<string, string>();
      for (const r of db.prepare(`SELECT a.id AS a, a.wallet AS w, coalesce(s.bags, 1) AS bags FROM accounts a LEFT JOIN ${TABLE} s ON s.account_id = a.id`).all() as { a: string; w: string; bags: number }[]) {
        all.set(r.a, r.w);
        if (r.bags) h.set(r.w, r.a);
      }
      watchers = w; holders = h; walletOf = all;
    } catch { /* accounts are not set up on this edge: no one to alert */ }
  };

  const recent = new Map<string, Alert[]>();
  const keep = (accountId: string, alert: Alert) => {
    const rows = [alert, ...(recent.get(accountId) ?? [])].slice(0, RECENT_PER_ACCOUNT);
    recent.delete(accountId); recent.set(accountId, rows);
    while (recent.size > 20_000) recent.delete(recent.keys().next().value!);
  };

  // Rate limits: per account, coin and group a cooldown (a Monitor event that grows to Danger still alerts once), and
  // at most PER_HOUR alerts per account.
  const last = new Map<string, { ts: number; level: SellEvent['level'] }>(), hourly = new Map<string, number[]>();
  const allow = (accountId: string, coin: string, group: SellGroup, level: SellEvent['level'], ts: number) => {
    const k = `${accountId}:${coin}:${group}`, prev = last.get(k);
    if (prev && ts - prev.ts < COOLDOWN_SEC && !(level === 'danger' && prev.level === 'monitor')) return false;
    const times = (hourly.get(accountId) ?? []).filter(x => x > ts - 3600);
    if (times.length >= PER_HOUR) { hourly.set(accountId, times); return false; }
    times.push(ts); hourly.set(accountId, times); last.set(k, { ts, level });
    if (last.size > 50_000) for (const [key, v] of last) if (v.ts <= ts - COOLDOWN_SEC) last.delete(key);
    if (hourly.size > 50_000) for (const [key, v] of hourly) if (!v.some(x => x > ts - 3600)) hourly.delete(key);
    return true;
  };

  const deliver = (coin: CoinState, e: SellEvent) => {
    if (!ctx.alerts) return 0;
    const key = coin.token.toLowerCase(), to = new Map<string, Reason>();
    for (const a of watchers.get(key) ?? []) to.set(a, 'watched');
    if (holders.size) for (const [w, v] of balancesOf(coin, new Set(holders.keys()))) if (v > 0n && !to.has(holders.get(w)!)) to.set(holders.get(w)!, 'bag');
    if (!to.size) return 0;
    const symbol = toUntrusted(coin.symbol ?? '', UNTRUSTED_LIMITS.symbol), sellers = new Set(e.wallets);
    const nativeUsd = edge.hype.latest, seller = e.sells.reduce((a, b) => b.sold > a.sold ? b : a, e.sells[0]!);
    let sent = 0;
    for (const [accountId, reason] of to) {
      const own = walletOf.get(accountId);
      if (own && sellers.has(own)) continue;
      if (!allow(accountId, key, e.group, e.level, e.lastTs)) continue;
      const { title, body } = alertText(e, symbol.text, edge.chain.profile.native, reason);
      const alert: Alert = { id: `dev_sell:${key}:${e.group}:${e.firstTx}`, ts: new Date(e.lastTs * 1000).toISOString(), kind: 'dev_sell', level: e.level,
        coin: getAddress(coin.token), wallet: getAddress(seller.wallet), ...(nativeUsd && e.native > 0 ? { sizeUsd: Math.round(e.native * nativeUsd * 100) / 100 } : {}),
        ...(symbol.text ? { symbol } : {}), title, body, url: `/coin/${getAddress(coin.token)}`, read: false };
      ctx.alerts.post(accountId, alert);
      keep(accountId, alert);
      sent++;
    }
    return sent;
  };

  const cursors = new WeakMap<CoinState, Trade>(), window = new SellWindow();
  /** Read the trades that arrived since the last scan; alert on insiders' sells. Returns the events found. */
  const scan = (): SellEvent[] => {
    const t = now(), events: SellEvent[] = [];
    if (t - loadedAt >= RELOAD_SEC) reload();
    for (const coin of edge.tracker.coins.values()) {
      const trades = coin.trades, newest = trades.at(-1);
      if (!newest) continue;
      const prev = cursors.get(coin);
      if (prev === newest) continue;
      const at = prev ? trades.lastIndexOf(prev) : -1;
      const todo = at >= 0 ? trades.slice(at + 1) : prev ? trades.filter(x => x.block > prev.block) : trades;
      cursors.set(coin, newest);
      // Only fresh sells from after the edge started: a restart replays the last hour, which must not alert again.
      const fresh = todo.filter(x => x.side === 'sell' && x.ts >= startedAt && x.ts >= t - FRESH_SEC);
      if (!fresh.length) continue;
      const excluded = edge.chain.excluded(coin), roles = rolesFor(coin);
      // Cheap first pass on the new transfers only: is any seller an insider?
      const sellers = tradeWallets(recentFlows(coin, fresh), new Set(fresh.map(x => x.tx.toLowerCase())), excluded);
      if (![...sellers.values()].some(s => s.sell && roles(s.sell).length)) continue;
      const found = window.add(coin.token.toLowerCase(), insiderSells(coin, fresh, excluded, roles));
      for (const e of found) {
        // Agents watching EKO's public stream (MCP watch) hear of every insider sell, whoever else is alerted.
        ctx.mcp?.event('dev_sell_alerts', { kind: e.group === 'dev' ? 'dev_sell' : 'insider_sell', coin: coin.token,
          title: `${e.group === 'dev' ? 'The dev' : `${e.wallets.length} insider wallet${e.wallets.length === 1 ? '' : 's'}`} sold ${(e.soldShare * 100).toFixed(1)}% of supply`,
          data: { level: e.level, soldSharePct: Math.round(e.soldShare * 1000) / 10, ofPositionPct: Math.round(e.ofPosition * 1000) / 10, wallets: e.wallets.length, native: Number(e.native.toPrecision(4)) } });
        deliver(coin, e); events.push(e);
      }
    }
    window.prune(t);
    return events;
  };

  // The coin page's list: every insider sell of 0.1% of supply or more the edge still holds, newest first.
  const coinMemo = new WeakMap<CoinState, { key: string; value: ReturnType<typeof coinView> }>();
  const coinView = (coin: CoinState) => {
    const sells = insiderSells(coin, coin.trades, edge.chain.excluded(coin), rolesFor(coin)), nativeUsd = edge.hype.latest;
    const row = (s: InsiderSell) => ({ wallet: getAddress(s.wallet), roles: s.roles, soldShare: s.soldShare, ofPosition: s.ofPosition, heldShare: s.heldShare,
      native: Number(s.native.toPrecision(6)), usd: nativeUsd ? Math.round(s.native * nativeUsd * 100) / 100 : null, ts: s.ts, tx: s.tx });
    const dev = sells.filter(s => s.roles.includes('dev')), launch = launchRoles(coin), counts: Partial<Record<InsiderRole, number>> = {};
    for (const r of launch.values()) for (const x of r) counts[x] = (counts[x] ?? 0) + 1;
    return { rows: sells.filter(s => s.soldShare >= ROW_MIN_SHARE).reverse().slice(0, COIN_ROWS).map(row),
      dev: { wallet: getAddress(coin.creator), soldShare: dev.reduce((n, s) => n + s.soldShare, 0), sells: dev.length },
      insiders: counts, unavailable: funding ? [] : ['funding' as const] };
  };
  const coinLimit = limiter(120, 60_000);
  app.get<{ Params: { address: string } }>('/v2/coins/:address/dev-sells', async (req, reply) => {
    if (!coinLimit(req.ip)) return fail(reply, 429, 'rate_limited', 'Too many requests. Try again in a minute.');
    const { address } = req.params;
    if (!isAddress(address, { strict: false })) return fail(reply, 400, 'bad_request', 'Not an address.');
    const coin = edge.tracker.coin(address);
    if (!coin) return fail(reply, 404, 'not_found', `EKO follows ${edge.chain.profile.text.launches} from the last 24 hours on ${edge.chain.profile.name}; this coin is not one of them yet.`);
    const c = edge.ctx(), key = `${activityKey(coin)}:${usdBucket(c.hypeUsd)}:${Math.floor(c.nowSec / 60)}`, hit = coinMemo.get(coin);
    const value = hit?.key === key ? hit.value : coinView(coin);
    coinMemo.set(coin, { key, value });
    return { version: 2, coin: getAddress(coin.token), asOfBlock: c.head, native: edge.chain.profile.native, minShare: ROW_MIN_SHARE, ...value };
  });

  const settingsOf = (accountId: string): DevSellSettings => {
    const r = db?.prepare(`SELECT watched, bags FROM ${TABLE} WHERE account_id = ?`).get(accountId) as { watched: number; bags: number } | undefined;
    return r ? { watched: !!r.watched, bags: !!r.bags } : DEFAULTS;
  };
  const rules = { minSupplyShare: RULES.minSupplyShare, minPositionShare: RULES.minPositionShare, dangerSupplyShare: RULES.dangerSupplyShare,
    devDangerPosition: RULES.devDangerPosition, windowSec: RULES.windowSec, cooldownSec: COOLDOWN_SEC, perHour: PER_HOUR };
  const writeLimit = limiter(30, 60_000);
  const signedIn = (req: FastifyRequest, reply: FastifyReply) => {
    if (!auth || !db) { void fail(reply, 503, 'unavailable', 'Accounts are not available here.'); return null; }
    return auth.need(req, reply) ?? null;
  };
  app.get('/v1/dev-sell-alerts', async (req, reply) => {
    const a = signedIn(req, reply); if (!a) return reply;
    return { settings: settingsOf(a.id), recent: recent.get(a.id) ?? [], rules };
  });
  app.put('/v1/dev-sell-alerts/settings', async (req, reply) => {
    const a = signedIn(req, reply); if (!a) return reply;
    if (!writeLimit(a.id)) return fail(reply, 429, 'rate_limited', 'Too many changes. Try again in a minute.');
    const body = SettingsSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, 'bad_request', 'Send watched and bags, each true or false.');
    try { assertStorage(); } catch (e) { if (e instanceof StorageFull) return fail(reply, 503, 'unavailable', 'Saving is paused for a moment. Try again later.'); throw e; }
    db!.prepare(`INSERT INTO ${TABLE}(account_id, watched, bags, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET watched = excluded.watched, bags = excluded.bags, updated_at = excluded.updated_at`)
      .run(a.id, body.data.watched ? 1 : 0, body.data.bags ? 1 : 0, Math.floor(now()));
    reload();
    return settingsOf(a.id);
  });

  auth?.onErase(accountId => {
    db?.prepare(`DELETE FROM ${TABLE} WHERE account_id = ?`).run(accountId);
    recent.delete(accountId); hourly.delete(accountId);
    // The account row goes after this hook: drop it from the maps now rather than at the next reload.
    walletOf.delete(accountId);
    for (const [w, a] of holders) if (a === accountId) holders.delete(w);
    for (const set of watchers.values()) set.delete(accountId);
  });

  return { scan, reload, deliver };
}

/** The coin with only its transfers from the oldest new trade's block on: the first pass reads only those. */
function recentFlows(coin: CoinState, todo: readonly Trade[]): CoinState {
  let from = Infinity;
  for (const t of todo) if (t.block < from) from = t.block;
  const flows = coin.flows;
  let i = flows.length;
  while (i > 0 && flows[i - 1]!.block >= from) i--;
  return i === 0 ? coin : { ...coin, flows: flows.slice(i) };
}

const feature: Feature = {
  register(ctx) {
    const { scan } = setup(ctx);
    const timer = setInterval(() => { try { scan(); } catch { /* the next scan picks up where this one stopped */ } }, 2000);
    timer.unref?.();
    ctx.app.addHook('onClose', async () => clearInterval(timer));
  },
};
export default feature;
