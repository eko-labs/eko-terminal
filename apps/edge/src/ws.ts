import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import type { Address } from 'viem';
import type { PairRow, RadarRow, Tick, Verdict } from '@eko/shared';
import type { Edge } from './service.js';
import type { CoinState } from './tracker.js';
import type { Trade } from './market.js';
import { feedItem, flowView, pairColumn, pairRow, progressBps, radarRow, unitScale, type ViewContext } from './views.js';
import { FLOW_WINDOWS } from './flow-stats.js';
import { activityKey, usdBucket } from './memo.js';
import { rankCoins } from './rank.js';
import { readCookie, sameOrigin, type AccountStore } from './accounts.js';
import { accountPush } from './agent-activity.js';

/** Channels that carry one account's own events: only a signed-in socket may join, and only its events reach it. */
const PRIVATE = new Set(['orders', 'approvals', 'agents', 'alerts']);
const RADAR_LIMIT = 100;
const PAIRS_PER_COL = 60;
const MAX_UPSERTS_PER_TICK = 40;
const MAX_TICKS_PER_TICK = 25;
const DELTA_THROTTLE_MS = 2_000;
export const MAX_BUFFERED_BYTES = 256 * 1024;
export const INBOUND_MSG_MAX = 60;
export const INBOUND_WINDOW_MS = 10_000;
const PAIR_COLUMNS = ['new', 'near_grad', 'migrated'] as const;
const ADDRESS_CH_RE = /^(coin|flow):0x[0-9a-fA-F]{40}$/;
const normalizeCh = (ch: string) => ADDRESS_CH_RE.test(ch) ? ch.toLowerCase() : ch;

interface CoinCursor {
  lastTrade: Trade | null;
  lastTradeKey: string | null;
  verdictStamp: string | null;
}

interface FlowCursor {
  key: string | null;
  lastPushAt: number;
}

const tradeCursorKey = (t: Trade) => `${t.tx}:${t.block}:${t.ts}:${t.side}:${t.hype}:${t.priceHype}`;
const verdictStampOf = (v: Verdict) => `${v.asOfBlock}:${v.level}:${v.reasons.length}`;

function freshTrades(trades: readonly Trade[], st: CoinCursor): Trade[] {
  if (!trades.length) return [];
  if (!st.lastTrade) return trades.slice(-MAX_TICKS_PER_TICK);
  const tail = trades.at(-1)!;
  if (tail === st.lastTrade || tradeCursorKey(tail) === st.lastTradeKey) return [];
  for (let i = trades.length - 2; i >= 0; i--) {
    const t = trades[i]!;
    if (t === st.lastTrade || tradeCursorKey(t) === st.lastTradeKey) {
      return trades.slice(i + 1).slice(-MAX_TICKS_PER_TICK);
    }
  }
  return trades.slice(-MAX_TICKS_PER_TICK);
}

/** Coarse lifecycle buckets matching the client's Quiet / Dead / Inactive thresholds so unchanged rows stay quiet. */
const ageBucket = (ageSec: number) => ageSec < 300 ? 0 : ageSec < 3600 ? 1 : 2;
/** Coarse percentage bucket (0.5% step) to suppress sub-display float jitter. */
const fpPct = (v: number | undefined) => v === undefined ? '' : String(Math.round(v * 2));

function radarFingerprint(r: RadarRow, c: CoinState, hypeBucket: number | null): string {
  const last = c.trades.at(-1);
  return [
    r.symbol.text,
    r.name.text,
    r.stage,
    hypeBucket ?? '',
    c.trades.length,
    last?.tx ?? '',
    last?.priceHype ?? '',
    c.netHype,
    r.trades1h ?? '',
    fpPct(r.change1hPct),
    r.verdict,
    r.verdictPending ? 1 : 0,
    r.topPlaybook ?? '',
    r.sellCheck?.status ?? '',
    r.ekoScore?.value ?? '',
    r.flow.activity?.buyers ?? '',
    fpPct(r.curvePct),
    fpPct(r.graduationPct),
    ageBucket(r.ageSec),
  ].join('|');
}

function pairFingerprint(r: PairRow, c: CoinState, hypeBucket: number | null): string {
  const last = c.trades.at(-1);
  return [
    r.symbol.text,
    r.name.text,
    r.stage,
    r.column,
    hypeBucket ?? '',
    c.trades.length,
    last?.tx ?? '',
    last?.priceHype ?? '',
    c.netHype,
    r.trades1h ?? '',
    fpPct(r.change1hPct),
    r.verdict,
    r.verdictPending ? 1 : 0,
    r.topPlaybook ?? '',
    r.sellCheck?.status ?? '',
    r.ekoScore?.value ?? '',
    r.buyers,
    fpPct(r.curvePct),
    fpPct(r.graduationPct),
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

  const writePayload = (ws: WebSocket, payload: string) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      ws.close(1008, 'slow');
      return;
    }
    ws.send(payload);
  };
  const send = (ws: WebSocket, msg: unknown) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      ws.close(1008, 'slow');
      return;
    }
    ws.send(JSON.stringify(msg));
  };
  const broadcast = (targets: readonly WebSocket[], msg: unknown) => {
    if (!targets.length) return;
    const payload = JSON.stringify(msg);
    for (const ws of targets) writePayload(ws, payload);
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
  let radarBusy = false;
  let pairsBusy = false;
  const yieldTick = () => new Promise<void>(r => setImmediate(r));
  const coinSubs = new Map<string, Set<WebSocket>>();
  const flowSubs = new Map<string, Set<WebSocket>>();
  const coinState = new Map<string, CoinCursor>();
  const flowState = new Map<string, FlowCursor>();

  const openSockets = (set: ReadonlySet<WebSocket>): WebSocket[] => {
    const out: WebSocket[] = [];
    for (const ws of set) if (ws.readyState === ws.OPEN) out.push(ws);
    return out;
  };

  const trackAddressSub = (ch: string, ws: WebSocket) => {
    if (ch.startsWith('coin:')) {
      let set = coinSubs.get(ch);
      if (!set) { set = new Set(); coinSubs.set(ch, set); }
      set.add(ws);
      if (!coinState.has(ch)) {
        const coin = edge.tracker.coin(ch.slice(5));
        const tail = coin?.trades.at(-1) ?? null;
        const assessment = coin ? edge.assessment(coin.token) : undefined;
        coinState.set(ch, {
          lastTrade: tail,
          lastTradeKey: tail ? tradeCursorKey(tail) : null,
          verdictStamp: assessment ? verdictStampOf(assessment.verdict) : null,
        });
      }
    } else if (ch.startsWith('flow:')) {
      let set = flowSubs.get(ch);
      if (!set) { set = new Set(); flowSubs.set(ch, set); }
      set.add(ws);
      if (!flowState.has(ch)) {
        const coin = edge.tracker.coin(ch.slice(5));
        flowState.set(ch, {
          key: coin ? `${activityKey(coin)}:${usdBucket(edge.hype.latest)}` : null,
          lastPushAt: -Infinity,
        });
      }
    }
  };

  const untrackAddressSub = (ch: string, ws: WebSocket) => {
    if (ch.startsWith('coin:')) {
      const set = coinSubs.get(ch);
      if (!set) return;
      set.delete(ws);
      if (!set.size) { coinSubs.delete(ch); coinState.delete(ch); }
    } else if (ch.startsWith('flow:')) {
      const set = flowSubs.get(ch);
      if (!set) return;
      set.delete(ws);
      if (!set.size) { flowSubs.delete(ch); flowState.delete(ch); }
    }
  };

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
    const account = opts.accounts?.bySession(readCookie(req)) ?? null;
    perAddress.set(ip, held + 1); lastHeard.set(socket, now());
    clients.set(socket, new Set());
    if (account) owner.set(socket, account.id);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      const subs = clients.get(socket);
      if (subs) {
        for (const ch of subs) if (ADDRESS_CH_RE.test(ch)) untrackAddressSub(ch, socket);
      }
      clients.delete(socket); owner.delete(socket); lastHeard.delete(socket);
      const n = (perAddress.get(ip) ?? 1) - 1; if (n > 0) perAddress.set(ip, n); else perAddress.delete(ip);
      clearUnusedSnapshots();
    };
    socket.on('close', cleanup);
    send(socket, { t: 'hello', serverTime: now(), session: account ? 'user' : 'anon', delayedSec: 0 });
    let inboundCount = 0;
    let inboundWindowStart = now();
    socket.on('message', (raw: Buffer) => {
      const ts = now();
      if (ts - inboundWindowStart >= INBOUND_WINDOW_MS) {
        inboundWindowStart = ts;
        inboundCount = 0;
      }
      if (++inboundCount > INBOUND_MSG_MAX) {
        socket.close(1008, 'rate_limited');
        return;
      }
      lastHeard.set(socket, ts);
      let msg: { op?: string; ch?: unknown };
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg.op === 'ping') return send(socket, { t: 'pong', serverTime: ts });
      if ((msg.op === 'sub' || msg.op === 'unsub') && Array.isArray(msg.ch)) {
        const subs = clients.get(socket);
        if (!subs) return;
        for (const rawCh of msg.ch.slice(0, 64)) {
          if (typeof rawCh !== 'string' || rawCh.length > 80) continue;
          const ch = normalizeCh(rawCh);
          if (PRIVATE.has(ch) && !owner.has(socket)) continue;
          // At most 64 channels per socket in all, not only per message.
          if (msg.op === 'sub') {
            if (!subs.has(ch) && subs.size >= 64) continue;
            subs.add(ch);
            if (ADDRESS_CH_RE.test(ch)) trackAddressSub(ch, socket);
            send(socket, { t: 'ack', ch, seq: currentSeq(ch, owner.get(socket)) });
          } else {
            subs.delete(ch);
            if (ADDRESS_CH_RE.test(ch)) untrackAddressSub(ch, socket);
          }
        }
        if (msg.op === 'unsub') clearUnusedSnapshots();
      }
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
    if (radarBusy || nowMs - lastRadarAt < deltaThrottleMs) return;
    lastRadarAt = nowMs;
    const ctx = edge.ctx();
    const top = rankCoins(edge.tracker.coins.values(), ctx.nowSec).slice(0, RADAR_LIMIT);
    const active = new Set<string>();
    let upserts = 0;
    const processOne = (i: number) => {
      const c = top[i]!;
      const key = c.token.toLowerCase();
      active.add(key);
      if (upserts >= MAX_UPSERTS_PER_TICK) return;
      const row = radarRow(c, edge.assessment(c.token), ctx, i + 1);
      const fp = radarFingerprint(row, c, usdBucket(ctx.hypeUsd));
      const prev = radarPrev.get(key);
      if (!prev || prev.fp !== fp) {
        upserts++;
        radarPrev.set(key, { address: row.address, fp });
        broadcast(subs, { t: 'ev', ch: 'radar', seq: nextSeq('radar'), ts: nowMs, kind: 'row_upsert', data: row });
      }
    };
    const finish = () => {
      for (const [key, prev] of radarPrev) {
        if (active.has(key)) continue;
        radarPrev.delete(key);
        broadcast(subs, { t: 'ev', ch: 'radar', seq: nextSeq('radar'), ts: nowMs, kind: 'row_remove', data: { address: prev.address } });
      }
    };
    const SYNC_CHUNK = 12;
    if (top.length <= SYNC_CHUNK) {
      for (let i = 0; i < top.length; i++) processOne(i);
      finish();
      return;
    }
    radarBusy = true;
    void (async () => {
      try {
        for (let i = 0; i < top.length; i++) {
          if (i > 0 && i % SYNC_CHUNK === 0) await yieldTick();
          processOne(i);
        }
        finish();
      } finally { radarBusy = false; }
    })();
  }

  function publishPairs(nowMs: number) {
    const subs = subscribersOf('pairs');
    if (!subs.length) {
      if (pairsPrev.size > 0 || lastPairsAt !== -Infinity) { pairsPrev.clear(); lastPairsAt = -Infinity; }
      return;
    }
    if (pairsBusy || nowMs - lastPairsAt < deltaThrottleMs) return;
    lastPairsAt = nowMs;
    const ctx = edge.ctx();
    const buckets: Record<PairRow['column'], CoinState[]> = { new: [], near_grad: [], migrated: [] };
    for (const c of edge.tracker.coins.values()) buckets[pairColumn(c, ctx)].push(c);
    buckets.new.sort((a, b) => b.ts - a.ts);
    buckets.near_grad.sort((a, b) => (progressBps(b, ctx) ?? 0) - (progressBps(a, ctx) ?? 0) || b.ts - a.ts);
    buckets.migrated.sort((a, b) => (b.graduatedTs ?? b.ts) - (a.graduatedTs ?? a.ts));
    const ordered: CoinState[] = [];
    for (const col of PAIR_COLUMNS) ordered.push(...buckets[col].slice(0, PAIRS_PER_COL));
    const active = new Set<string>();
    let upserts = 0;
    const processOne = (c: CoinState) => {
      const key = c.token.toLowerCase();
      active.add(key);
      if (upserts >= MAX_UPSERTS_PER_TICK) return;
      const row = pairRow(c, edge.assessment(c.token), ctx);
      const fp = pairFingerprint(row, c, usdBucket(ctx.hypeUsd));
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
    };
    const finish = () => {
      for (const [key, prev] of pairsPrev) {
        if (active.has(key)) continue;
        pairsPrev.delete(key);
        broadcast(subs, { t: 'ev', ch: 'pairs', seq: nextSeq('pairs'), ts: nowMs, kind: 'pair_remove', data: { address: prev.address, column: prev.column } });
      }
    };
    const SYNC_CHUNK = 12;
    if (ordered.length <= SYNC_CHUNK) {
      for (const c of ordered) processOne(c);
      finish();
      return;
    }
    pairsBusy = true;
    void (async () => {
      try {
        for (let i = 0; i < ordered.length; i++) {
          if (i > 0 && i % SYNC_CHUNK === 0) await yieldTick();
          processOne(ordered[i]!);
        }
        finish();
      } finally { pairsBusy = false; }
    })();
  }

  function publishCoins(nowMs: number) {
    if (!coinSubs.size) return;
    let ctx: ViewContext | undefined;
    for (const [ch, set] of coinSubs) {
      const subs = openSockets(set);
      if (!subs.length) {
        coinSubs.delete(ch);
        coinState.delete(ch);
        continue;
      }
      const coin = edge.tracker.coin(ch.slice(5));
      if (!coin) continue;
      let st = coinState.get(ch);
      if (!st) {
        st = { lastTrade: null, lastTradeKey: null, verdictStamp: null };
        coinState.set(ch, st);
      }
      ctx ??= edge.ctx();
      const fresh = freshTrades(coin.trades, st);
      if (fresh.length) {
        const tail = coin.trades.at(-1)!;
        st.lastTrade = tail;
        st.lastTradeKey = tradeCursorKey(tail);
        if (ctx.hypeUsd && ctx.hypeUsd > 0) {
          const scale = unitScale(coin);
          for (const trade of fresh) {
            const tick: Tick = {
              ts: trade.ts,
              price: trade.priceHype * ctx.hypeUsd * scale,
              volumeUsd: trade.hype * ctx.hypeUsd,
              block: trade.block,
            };
            broadcast(subs, { t: 'ev', ch, seq: nextSeq(ch), ts: trade.ts * 1000, kind: 'tick', data: tick });
          }
        }
      }
      const assessment = edge.assessment(coin.token);
      if (assessment) {
        const stamp = verdictStampOf(assessment.verdict);
        if (st.verdictStamp !== stamp) {
          st.verdictStamp = stamp;
          broadcast(subs, { t: 'ev', ch, seq: nextSeq(ch), ts: nowMs, kind: 'verdict', data: assessment.verdict });
        }
      }
    }
  }

  function publishFlows(nowMs: number) {
    if (!flowSubs.size) return;
    let ctx: ViewContext | undefined;
    for (const [ch, set] of flowSubs) {
      const subs = openSockets(set);
      if (!subs.length) {
        flowSubs.delete(ch);
        flowState.delete(ch);
        continue;
      }
      const coin = edge.tracker.coin(ch.slice(5));
      if (!coin) continue;
      let st = flowState.get(ch);
      if (!st) {
        st = { key: null, lastPushAt: -Infinity };
        flowState.set(ch, st);
      }
      if (nowMs - st.lastPushAt < deltaThrottleMs) continue;
      ctx ??= edge.ctx();
      const nextKey = `${activityKey(coin)}:${usdBucket(ctx.hypeUsd)}`;
      if (st.key === nextKey) continue;
      st.key = nextKey;
      st.lastPushAt = nowMs;
      const excluded = edge.chain.excluded(coin);
      for (const w of FLOW_WINDOWS) {
        const flow = flowView(coin, ctx, w, excluded);
        broadcast(subs, { t: 'ev', ch, seq: nextSeq(ch), ts: nowMs, kind: 'flow', data: flow });
      }
    }
  }

  const publish = function publish() {
    const nowMs = now();
    publishFeed();
    publishRadar(nowMs);
    publishPairs(nowMs);
    publishCoins(nowMs);
    publishFlows(nowMs);
  };
  return { publish, pushTo };
}
