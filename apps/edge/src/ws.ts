import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import type { Address } from 'viem';
import type { PairRow, RadarRow } from '@eko/shared';
import type { Edge } from './service.js';
import type { CoinState } from './tracker.js';
import { feedItem, pairColumn, pairRow, progressBps, radarRow } from './views.js';
import { rankCoins } from './rank.js';
import { readCookie, sameOrigin, type AccountStore } from './accounts.js';
import { accountPush } from './agent-activity.js';

/** Channels that carry one account's own events: only a signed-in socket may join, and only its events reach it. */
const PRIVATE = new Set(['orders', 'approvals', 'agents', 'alerts']);
const RADAR_LIMIT = 100;
const PAIRS_PER_COL = 60;
const MAX_UPSERTS_PER_TICK = 40;
const DELTA_THROTTLE_MS = 2_000;
const PAIR_COLUMNS = ['new', 'near_grad', 'migrated'] as const;

/** Coarse lifecycle buckets matching the client's Quiet / Dead / Inactive thresholds so unchanged rows stay quiet. */
const ageBucket = (ageSec: number) => ageSec < 300 ? 0 : ageSec < 3600 ? 1 : 2;

function radarFingerprint(r: RadarRow): string {
  return [
    r.symbol.text,
    r.name.text,
    r.stage,
    r.priceUsd,
    r.change1hPct,
    r.volume1hUsd ?? '',
    r.trades1h ?? '',
    r.marketCapUsd ?? '',
    r.liquidityUsd,
    r.verdict,
    r.verdictPending ? 1 : 0,
    r.topPlaybook ?? '',
    r.sellCheck?.status ?? '',
    r.ekoScore?.value ?? '',
    r.flow.activity?.buyers ?? '',
    r.curvePct ?? '',
    r.graduationPct ?? '',
    ageBucket(r.ageSec),
  ].join('|');
}

function pairFingerprint(r: PairRow): string {
  return [
    r.symbol.text,
    r.name.text,
    r.stage,
    r.column,
    r.priceUsd,
    r.change1hPct,
    r.volume1hUsd ?? '',
    r.trades1h ?? '',
    r.marketCapUsd ?? '',
    r.liquidityUsd,
    r.verdict,
    r.verdictPending ? 1 : 0,
    r.topPlaybook ?? '',
    r.sellCheck?.status ?? '',
    r.ekoScore?.value ?? '',
    r.buyers,
    r.curvePct ?? '',
    r.graduationPct ?? '',
    ageBucket(r.ageSec),
  ].join('|');
}

/**
 * The web app's realtime socket: hello on connect, pong to ping, ack to every subscription, new feed items pushed to
 * `feed` subscribers, throttled delta diffs pushed to `radar` and `pairs` subscribers (zero work when unsubscribed),
 * and a signed-in wallet's own orders, approvals and agent events pushed to it alone. Nothing is accepted from the
 * client but sub/unsub/ping.
 */
export async function registerRealtime(
  app: FastifyInstance,
  edge: Edge,
  opts: { maxClients?: number; maxPerAddress?: number; idleMs?: number; accounts?: AccountStore; now?: () => number; deltaThrottleMs?: number } = {},
) {
  await app.register(fastifyWebsocket, { options: { maxPayload: 4096 } });
  const now = opts.now ?? (() => Date.now());
  const deltaThrottleMs = opts.deltaThrottleMs ?? DELTA_THROTTLE_MS;
  const clients = new Map<WebSocket, Set<string>>();
  const owner = new Map<WebSocket, string>();
  // Slots are shared, so no one address may hold many, a socket that stops talking is closed (the web app pings every
  // 10 s and reconnects with its subscriptions), and another site's page cannot open a socket with this site's cookie.
  const perAddress = new Map<string, number>(), lastHeard = new Map<WebSocket, number>();
  const idleMs = opts.idleMs ?? 120_000;
  const sweep = setInterval(() => { const cutoff = now() - idleMs; for (const [ws, t] of lastHeard) if (t < cutoff) ws.close(1001, 'idle'); }, Math.min(30_000, idleMs / 2));
  sweep.unref?.();
  app.addHook('onClose', async () => clearInterval(sweep));

  const seqByKey = new Map<string, number>();
  const seqKey = (ch: string, accountId?: string) => PRIVATE.has(ch) && accountId ? `${ch}:${accountId}` : ch;
  const currentSeq = (ch: string, accountId?: string) => seqByKey.get(seqKey(ch, accountId)) ?? 0;
  const nextSeq = (ch: string, accountId?: string) => {
    const k = seqKey(ch, accountId);
    const next = (seqByKey.get(k) ?? 0) + 1;
    seqByKey.set(k, next);
    return next;
  };

  const send = (ws: WebSocket, msg: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };
  const broadcast = (targets: readonly WebSocket[], msg: unknown) => {
    if (!targets.length) return;
    const payload = JSON.stringify(msg);
    for (const ws of targets) if (ws.readyState === ws.OPEN) ws.send(payload);
  };
  const subscribersOf = (ch: string): WebSocket[] => {
    const out: WebSocket[] = [];
    for (const [ws, subs] of clients) if (subs.has(ch) && ws.readyState === ws.OPEN) out.push(ws);
    return out;
  };
  const hasSubscribers = (ch: string): boolean => {
    for (const subs of clients.values()) if (subs.has(ch)) return true;
    return false;
  };

  const radarPrev = new Map<string, { address: Address; fp: string }>();
  const pairsPrev = new Map<string, { address: Address; column: PairRow['column']; fp: string }>();
  let lastRadarAt = -Infinity;
  let lastPairsAt = -Infinity;

  const clearUnusedSnapshots = () => {
    if (!hasSubscribers('radar')) { radarPrev.clear(); lastRadarAt = -Infinity; }
    if (!hasSubscribers('pairs')) { pairsPrev.clear(); lastPairsAt = -Infinity; }
  };

  // The web app connects to `${API_BASE}/ws` (/v1/ws); /ws is kept for other clients.
  const handler = (socket: WebSocket, req: FastifyRequest) => {
    if (!sameOrigin(req)) { socket.close(1008, 'origin'); return; }
    if (clients.size >= (opts.maxClients ?? 2000)) { socket.close(1013, 'busy'); return; }
    let ip = 'unknown'; try { ip = req.ip || ip; } catch { /* no socket address (in-process tests) */ }
    const held = perAddress.get(ip) ?? 0;
    if (held >= (opts.maxPerAddress ?? 20)) { socket.close(1013, 'too many sockets from this address'); return; }
    perAddress.set(ip, held + 1); lastHeard.set(socket, now());
    clients.set(socket, new Set());
    const account = opts.accounts?.bySession(readCookie(req)) ?? null;
    if (account) owner.set(socket, account.id);
    send(socket, { t: 'hello', serverTime: now(), session: account ? 'user' : 'anon', delayedSec: 0 });
    socket.on('message', (raw: Buffer) => {
      lastHeard.set(socket, now());
      let msg: { op?: string; ch?: unknown };
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg.op === 'ping') return send(socket, { t: 'pong', serverTime: now() });
      if ((msg.op === 'sub' || msg.op === 'unsub') && Array.isArray(msg.ch)) {
        const subs = clients.get(socket)!;
        for (const ch of msg.ch.slice(0, 64)) {
          if (typeof ch !== 'string' || ch.length > 80 || (PRIVATE.has(ch) && !owner.has(socket))) continue;
          // At most 64 channels per socket in all, not only per message.
          if (msg.op === 'sub') {
            if (!subs.has(ch) && subs.size >= 64) continue;
            subs.add(ch);
            send(socket, { t: 'ack', ch, seq: currentSeq(ch, owner.get(socket)) });
          } else {
            subs.delete(ch);
          }
        }
        if (msg.op === 'unsub') clearUnusedSnapshots();
      }
    });
    socket.on('close', () => {
      clients.delete(socket); owner.delete(socket); lastHeard.delete(socket);
      const n = (perAddress.get(ip) ?? 1) - 1; if (n > 0) perAddress.set(ip, n); else perAddress.delete(ip);
      clearUnusedSnapshots();
    });
  };
  app.get('/v1/ws', { websocket: true }, handler);
  app.get('/ws', { websocket: true }, handler);

  /** Send one account's event to its own sockets on that channel. */
  function pushTo(accountId: string, ch: string, kind: string, data: unknown) {
    const msg = { t: 'ev', ch, seq: nextSeq(ch, accountId), ts: now(), kind, data };
    for (const [ws, subs] of clients) if (owner.get(ws) === accountId && subs.has(ch)) send(ws, msg);
  }

  // The server's routes push an account's own events (an agent's live calls) through the app's bridge.
  accountPush(app).deliver = pushTo;

  // Push feed items that landed since the last push (called after each tracker tick).
  let pushed = edge.tracker.feed.at(-1)?.id ?? null;
  function publishFeed() {
    const feed = edge.tracker.feed;
    const from = pushed ? feed.findIndex(e => e.id === pushed) + 1 : 0;
    const fresh = feed.slice(from > 0 ? from : feed.length > 50 ? feed.length - 50 : 0);
    if (!fresh.length) return;
    pushed = fresh.at(-1)!.id;
    const subs = subscribersOf('feed');
    if (!subs.length) return;
    for (const e of fresh) {
      broadcast(subs, { t: 'ev', ch: 'feed', seq: nextSeq('feed'), ts: e.ts * 1000, kind: 'item', data: feedItem(e, edge.assessment(e.coin), edge.tracker.coin(e.coin)) });
    }
  }

  function publishRadar(nowMs: number) {
    const subs = subscribersOf('radar');
    if (!subs.length) {
      if (radarPrev.size > 0 || lastRadarAt !== -Infinity) { radarPrev.clear(); lastRadarAt = -Infinity; }
      return;
    }
    if (nowMs - lastRadarAt < deltaThrottleMs) return;
    lastRadarAt = nowMs;
    const ctx = edge.ctx();
    const top = rankCoins(edge.tracker.coins.values(), ctx.nowSec).slice(0, RADAR_LIMIT);
    const active = new Set<string>();
    let upserts = 0;
    for (let i = 0; i < top.length; i++) {
      const c = top[i]!;
      const key = c.token.toLowerCase();
      active.add(key);
      if (upserts >= MAX_UPSERTS_PER_TICK) continue;
      const row = radarRow(c, edge.assessment(c.token), ctx, i + 1);
      const fp = radarFingerprint(row);
      const prev = radarPrev.get(key);
      if (!prev || prev.fp !== fp) {
        upserts++;
        radarPrev.set(key, { address: row.address, fp });
        broadcast(subs, { t: 'ev', ch: 'radar', seq: nextSeq('radar'), ts: nowMs, kind: 'row_upsert', data: row });
      }
    }
    for (const [key, prev] of radarPrev) {
      if (active.has(key)) continue;
      radarPrev.delete(key);
      broadcast(subs, { t: 'ev', ch: 'radar', seq: nextSeq('radar'), ts: nowMs, kind: 'row_remove', data: { address: prev.address } });
    }
  }

  function publishPairs(nowMs: number) {
    const subs = subscribersOf('pairs');
    if (!subs.length) {
      if (pairsPrev.size > 0 || lastPairsAt !== -Infinity) { pairsPrev.clear(); lastPairsAt = -Infinity; }
      return;
    }
    if (nowMs - lastPairsAt < deltaThrottleMs) return;
    lastPairsAt = nowMs;
    const ctx = edge.ctx();
    const buckets: Record<PairRow['column'], CoinState[]> = { new: [], near_grad: [], migrated: [] };
    for (const c of edge.tracker.coins.values()) buckets[pairColumn(c, ctx)].push(c);
    buckets.new.sort((a, b) => b.ts - a.ts);
    buckets.near_grad.sort((a, b) => (progressBps(b, ctx) ?? 0) - (progressBps(a, ctx) ?? 0) || b.ts - a.ts);
    buckets.migrated.sort((a, b) => (b.graduatedTs ?? b.ts) - (a.graduatedTs ?? a.ts));
    const active = new Set<string>();
    let upserts = 0;
    for (const col of PAIR_COLUMNS) {
      const picked = buckets[col].slice(0, PAIRS_PER_COL);
      for (const c of picked) {
        const key = c.token.toLowerCase();
        active.add(key);
        if (upserts >= MAX_UPSERTS_PER_TICK) continue;
        const row = pairRow(c, edge.assessment(c.token), ctx);
        const fp = pairFingerprint(row);
        const prev = pairsPrev.get(key);
        if (!prev || prev.column !== row.column || prev.fp !== fp) {
          upserts++;
          const movedFrom = prev && prev.column !== row.column ? prev.column : null;
          pairsPrev.set(key, { address: row.address, column: row.column, fp });
          broadcast(subs, { t: 'ev', ch: 'pairs', seq: nextSeq('pairs'), ts: nowMs, kind: 'pair_upsert', data: row });
          if (movedFrom) {
            broadcast(subs, { t: 'ev', ch: 'pairs', seq: nextSeq('pairs'), ts: nowMs, kind: 'pair_remove', data: { address: row.address, column: movedFrom } });
          }
        }
      }
    }
    for (const [key, prev] of pairsPrev) {
      if (active.has(key)) continue;
      pairsPrev.delete(key);
      broadcast(subs, { t: 'ev', ch: 'pairs', seq: nextSeq('pairs'), ts: nowMs, kind: 'pair_remove', data: { address: prev.address, column: prev.column } });
    }
  }

  const publish = function publish() {
    const nowMs = now();
    publishFeed();
    publishRadar(nowMs);
    publishPairs(nowMs);
  };
  return { publish, pushTo };
}
