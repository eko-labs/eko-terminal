import { getAddress, isAddress } from 'viem';
import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Alert } from '@eko/shared';
import { toUntrusted, UNTRUSTED_LIMITS } from '@eko/untrusted';
import { limiter } from '../../accounts.js';
import { assertStorage, StorageFull } from '../../storage-guard.js';
import type { Feature, FeatureContext } from '../index.js';
import { WalletTradeIndex, type WalletIndexOptions, type WalletTrade } from './trades.js';

/**
 * Wallet tracker: an account follows up to `MAX_PER_ACCOUNT` wallets by address, with a nickname, and sees what they
 * buy and sell on the coins EKO follows, with each coin's current verdict. The feed is read from the trades the tracker
 * already holds (trades.ts), so following a wallet adds no chain reads. An account may ask for an in-site alert when
 * one of its wallets buys. Signed-out visitors can read the feed of up to `MAX_ANONYMOUS` addresses their browser keeps.
 *
 * The list is stored in EKO's history SQLite file, one row per account and wallet; it is erased with the account.
 */
export const MAX_PER_ACCOUNT = 50, MAX_ANONYMOUS = 3, FEED_ROWS = 100, NICKNAME_MAX = 32;
/** A buy alerts only while it is this fresh, and the same wallet buying the same coin alerts at most once per cooldown. */
export const ALERT_FRESH_SEC = 300, ALERT_COOLDOWN_SEC = 600;
const TABLE = 'wallet_tracker_wallets';

/** Nicknames are the account's own words, kept as plain text: control characters out, whitespace collapsed. */
const NicknameSchema = z.string().transform(s => s.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()).pipe(z.string().max(NICKNAME_MAX));
const BodySchema = z.object({ wallet: z.string().max(64), nickname: NicknameSchema.default(''), alerts: z.boolean().default(false) });

interface Row { wallet: string; nickname: string; alerts: number; created_at: number }
interface Sub { accountId: string; nickname: string; alerts: boolean }

const fail = (reply: FastifyReply, status: number, error: string, message: string) => reply.code(status).send({ error, message });
const nickname = (s: string) => toUntrusted(s, NICKNAME_MAX);

export interface WalletTrackerOptions { index?: WalletIndexOptions; now?: () => number; scanEveryMs?: number }

/** Set up the feature's table, index and routes. Returns the parts tests drive directly. */
export function setup(ctx: FeatureContext, opts: WalletTrackerOptions = {}) {
  const { app, edge, store, auth } = ctx;
  const now = opts.now ?? (() => Date.now() / 1000);
  const index = new WalletTradeIndex(opts.index);
  const startedAt = now();
  const db = store?.db;
  db?.exec(`CREATE TABLE IF NOT EXISTS ${TABLE}(account_id TEXT NOT NULL, wallet TEXT NOT NULL, nickname TEXT NOT NULL, alerts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, PRIMARY KEY(account_id, wallet)); CREATE INDEX IF NOT EXISTS ${TABLE}_wallet ON ${TABLE}(wallet);`);

  // Who follows each wallet, kept in memory for alerts and to pin those wallets in the index.
  const subs = new Map<string, Sub[]>();
  const reload = (wallet?: string) => {
    if (!db) return;
    const rows = db.prepare(`SELECT account_id AS accountId, wallet, nickname, alerts FROM ${TABLE}${wallet ? ' WHERE wallet = ?' : ''}`).all(...(wallet ? [wallet] : [])) as { accountId: string; wallet: string; nickname: string; alerts: number }[];
    if (wallet) subs.delete(wallet); else subs.clear();
    for (const r of rows) { const list = subs.get(r.wallet) ?? []; list.push({ accountId: r.accountId, nickname: r.nickname, alerts: !!r.alerts }); subs.set(r.wallet, list); }
    index.pin(subs.keys());
  };
  reload();

  const alerted = new Map<string, number>();
  const alertFor = (t: WalletTrade) => {
    if (t.side !== 'buy' || !ctx.alerts || t.ts < startedAt || t.ts < now() - ALERT_FRESH_SEC) return;
    const followers = subs.get(t.wallet)?.filter(s => s.alerts);
    if (!followers?.length) return;
    const coin = edge.tracker.coin(t.coin), symbol = toUntrusted(coin?.symbol ?? '', UNTRUSTED_LIMITS.symbol);
    const size = t.usd !== null ? `about $${t.usd >= 100 ? Math.round(t.usd).toLocaleString('en-US') : t.usd.toFixed(2)}` : `${t.native.toPrecision(3)} ${edge.chain.profile.native}`;
    for (const s of followers) {
      const key = `${s.accountId}:${t.wallet}:${t.coin}`;
      if ((alerted.get(key) ?? 0) > t.ts - ALERT_COOLDOWN_SEC) continue;
      alerted.set(key, t.ts);
      const who = s.nickname ? nickname(s.nickname).text : `${t.wallet.slice(0, 6)}…${t.wallet.slice(-4)}`;
      const alert: Alert = { id: `wallet_trade:${s.accountId.slice(0, 12)}:${t.tx}:${t.coin}`, ts: new Date(t.ts * 1000).toISOString(), kind: 'wallet_trade',
        coin: getAddress(t.coin), wallet: getAddress(t.wallet), ...(t.usd !== null ? { sizeUsd: Math.round(t.usd * 100) / 100 } : {}),
        ...(symbol.text ? { symbol } : {}), title: `Tracked wallet ${who} bought`, body: `It bought ${size} of this coin. Check the coin before you trade.`,
        url: `/coin/${getAddress(t.coin)}`, read: false };
      ctx.alerts.post(s.accountId, alert);
    }
    if (alerted.size > 50_000) for (const [k, ts] of alerted) if (ts <= t.ts - ALERT_COOLDOWN_SEC) alerted.delete(k);
  };

  const scan = () => index.scan(edge.tracker.coins.values(), now(), { excluded: c => edge.chain.excluded(c), nativeUsd: edge.hype.latest, onTrade: alertFor });

  const row = (t: WalletTrade, names?: Map<string, string>) => {
    const coin = edge.tracker.coin(t.coin), name = names?.get(t.wallet);
    return { wallet: getAddress(t.wallet), ...(name !== undefined ? { nickname: nickname(name) } : {}), coin: getAddress(t.coin),
      symbol: toUntrusted(coin?.symbol ?? '', UNTRUSTED_LIMITS.symbol), side: t.side, native: Number(t.native.toPrecision(6)), usd: t.usd === null ? null : Math.round(t.usd * 100) / 100,
      ts: t.ts, tx: t.tx, verdict: edge.assessment(t.coin)?.verdict.level ?? 'pending' };
  };
  const list = (accountId: string) => (db?.prepare(`SELECT wallet, nickname, alerts, created_at FROM ${TABLE} WHERE account_id = ? ORDER BY created_at DESC, wallet LIMIT ?`).all(accountId, MAX_PER_ACCOUNT) ?? []) as unknown as Row[];
  const item = (r: Row) => ({ wallet: getAddress(r.wallet), nickname: nickname(r.nickname), alerts: !!r.alerts, createdAt: r.created_at });

  const writeLimit = limiter(60, 60_000), readLimit = limiter(120, 60_000);
  const signedIn = (req: FastifyRequest, reply: FastifyReply) => {
    if (!auth || !db) { void fail(reply, 503, 'unavailable', 'Accounts are not available here.'); return null; }
    return auth.need(req, reply) ?? null;
  };

  app.get('/v1/tracked-wallets', async (req, reply) => {
    const a = signedIn(req, reply); if (!a) return reply;
    return { items: list(a.id).map(item), limit: MAX_PER_ACCOUNT };
  });
  app.post('/v1/tracked-wallets', async (req, reply) => {
    const a = signedIn(req, reply); if (!a) return reply;
    if (!writeLimit(a.id)) return fail(reply, 429, 'rate_limited', 'Too many changes. Try again in a minute.');
    const body = BodySchema.safeParse(req.body);
    if (!body.success || !isAddress(body.data.wallet.trim(), { strict: false })) return fail(reply, 400, 'bad_request', `Enter a wallet address (0x…) and a nickname of up to ${NICKNAME_MAX} characters.`);
    const wallet = body.data.wallet.trim().toLowerCase();
    const exists = db!.prepare(`SELECT 1 FROM ${TABLE} WHERE account_id = ? AND wallet = ?`).get(a.id, wallet);
    if (!exists && (db!.prepare(`SELECT count(*) AS n FROM ${TABLE} WHERE account_id = ?`).get(a.id) as { n: number }).n >= MAX_PER_ACCOUNT) {
      return fail(reply, 400, 'limit_reached', `You can track up to ${MAX_PER_ACCOUNT} wallets. Remove one to add another.`);
    }
    try { assertStorage(); } catch (e) { if (e instanceof StorageFull) return fail(reply, 503, 'unavailable', 'Saving is paused for a moment. Try again later.'); throw e; }
    db!.prepare(`INSERT INTO ${TABLE}(account_id, wallet, nickname, alerts, created_at) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(account_id, wallet) DO UPDATE SET nickname = excluded.nickname, alerts = excluded.alerts`).run(a.id, wallet, body.data.nickname, body.data.alerts ? 1 : 0, Math.floor(now()));
    reload(wallet);
    return item(db!.prepare(`SELECT wallet, nickname, alerts, created_at FROM ${TABLE} WHERE account_id = ? AND wallet = ?`).get(a.id, wallet) as unknown as Row);
  });
  app.delete<{ Params: { wallet: string } }>('/v1/tracked-wallets/:wallet', async (req, reply) => {
    const a = signedIn(req, reply); if (!a) return reply;
    if (!writeLimit(a.id)) return fail(reply, 429, 'rate_limited', 'Too many changes. Try again in a minute.');
    const wallet = req.params.wallet.toLowerCase();
    if (!isAddress(wallet, { strict: false })) return fail(reply, 400, 'bad_request', 'Invalid wallet address.');
    db!.prepare(`DELETE FROM ${TABLE} WHERE account_id = ? AND wallet = ?`).run(a.id, wallet);
    reload(wallet);
    return { ok: true };
  });
  // The feed: an account's own wallets, or (`?wallets=a,b,c`, no sign-in) up to three addresses a visitor's browser keeps.
  app.get<{ Querystring: { wallets?: string } }>('/v1/tracked-wallets/feed', async (req, reply) => {
    if (req.query.wallets !== undefined) {
      if (!readLimit(req.ip)) return fail(reply, 429, 'rate_limited', 'Too many requests. Try again in a minute.');
      const wallets = [...new Set(req.query.wallets.split(',').map(w => w.trim().toLowerCase()).filter(Boolean))];
      if (wallets.length > MAX_ANONYMOUS || !wallets.every(w => isAddress(w, { strict: false }))) {
        return fail(reply, 400, 'bad_request', `Without signing in you can follow up to ${MAX_ANONYMOUS} wallet addresses.`);
      }
      return { rows: index.recent(wallets, FEED_ROWS).map(t => row(t)) };
    }
    const a = signedIn(req, reply); if (!a) return reply;
    const mine = list(a.id), names = new Map(mine.map(r => [r.wallet, r.nickname]));
    return { rows: index.recent(mine.map(r => r.wallet), FEED_ROWS).map(t => row(t, names)) };
  });

  auth?.onErase(accountId => {
    if (!db) return;
    const wallets = (db.prepare(`SELECT wallet FROM ${TABLE} WHERE account_id = ?`).all(accountId) as { wallet: string }[]).map(r => r.wallet);
    db.prepare(`DELETE FROM ${TABLE} WHERE account_id = ?`).run(accountId);
    for (const w of wallets) reload(w);
  });

  return { index, scan, reload };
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
