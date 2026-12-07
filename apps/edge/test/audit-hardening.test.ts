import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import WebSocket from 'ws';
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { loadElysiumRegistry } from '@eko/chain';
import { AccountStore, readCookie } from '../src/accounts.js';
import { HistoryStore } from '../src/history.js';
import { Tracker, type CoinState, type Rpc } from '../src/tracker.js';
import { Edge } from '../src/service.js';
import { HypeUsd } from '../src/hype.js';
import { buildServer } from '../src/server.js';
import { INBOUND_MSG_MAX, INBOUND_WINDOW_MS, MAX_BUFFERED_BYTES, registerRealtime } from '../src/ws.js';
import { indexRepeatEarlyBuyers, smartBuyersInCoin } from '../src/smart-wallets.js';
import walletTagsFeature from '../src/features/wallet_tags/index.js';
import { WatchStream } from '../src/watch.js';

const registry = loadElysiumRegistry();
const host = 'eko.test';
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map(a => a.close()));
});

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);

let txSeq = 0;
function makeCoin(id: number, symbol: string, opts: { ts?: number; graduated?: boolean; netHype?: number; creator?: Address } = {}): CoinState {
  const token = A(0x5000 + id);
  const manager = A(0x9a1);
  const launcher = A(0xfac);
  const dev = opts.creator ?? A(0xde5);
  const ts = opts.ts ?? 1_800_000_000 + id * 3600;
  const supply = 1_000_000_000n * 10n ** 18n;
  return {
    launchpad: 'pons',
    key: null,
    flipped: false,
    supplyFromMints: false,
    launcher,
    manager,
    token,
    creator: dev,
    poolId: `0x${'0'.repeat(64)}` as Hex,
    quote: zeroAddress,
    supply,
    configId: 0n,
    firstBuyIn: 0n,
    firstBuyOut: 0n,
    feeRecipient: dev,
    feeLocked: false,
    block: 1000,
    ts,
    tx: `0x${'0'.repeat(64)}` as Hex,
    trades: [],
    netHype: opts.netHype ?? 0,
    sqrtPriceX96: null,
    graduated: opts.graduated ?? false,
    name: symbol,
    symbol,
    flows: [{ tx: `0x${'0'.repeat(64)}` as Hex, block: 1000, ts, from: zeroAddress, to: manager.toLowerCase(), value: supply }],
  } as CoinState;
}

function addTrade(c: CoinState, wallet: Address, router: Address, side: 'buy' | 'sell', eth: number, offsetSec: number, millions = 10): Hex {
  const tx = keccak256(toHex(`audit-hardening-tx-${txSeq++}`));
  const ts = c.ts + offsetSec;
  const block = c.block + Math.max(0, offsetSec);
  const value = BigInt(millions) * 1_000_000n * 10n ** 18n;
  c.trades.push({ ts, block, tx, sender: router, side, hype: eth, tokens: millions * 1e6, priceHype: eth / (millions * 1e6) });
  c.netHype += side === 'buy' ? eth : -eth;
  const pool = c.manager.toLowerCase(), w = wallet.toLowerCase(), r = router.toLowerCase();
  const hops: [string, string][] = side === 'buy' ? [[pool, r], [r, w]] : [[w, r], [r, pool]];
  for (const [from, to] of hops) c.flows.push({ tx, block, ts, from, to, value });
  return tx;
}

function makeServer(extra: Parameters<typeof buildServer>[1] = {}, now?: () => number) {
  const store = new HistoryStore(':memory:');
  const accounts = new AccountStore(store.db);
  const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
  const tracker = new Tracker(rpc, registry);
  tracker.head = 1000n;
  const edge = new Edge(tracker, rpc, registry, new HypeUsd(async () => new Response(JSON.stringify({ price: '25' }))), now ? { now } : undefined);
  const app = buildServer(edge, { store, accounts, ...extra });
  apps.push(app);
  return { app, store, accounts, edge, tracker };
}

describe('1. /v2/pairs stage allowlist & bounded cache (unbounded-pairs-cache-dos)', () => {
  it('accepts omitted and allowlisted stages, rejects invalid or repeated stages with 400 before touching cache/jobs', async () => {
    const { app, edge } = makeServer();

    for (const q of ['', '?stage=new', '?stage=near_grad', '?stage=migrated']) {
      const res = await app.inject({ url: `/v2/pairs${q}`, headers: { host } });
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.json().rows)).toBe(true);
    }

    const ctxSpy = vi.spyOn(edge, 'ctx');
    const badQueries = [
      '?stage=',
      '?stage=invalid',
      '?stage=NEW',
      '?stage=new&stage=migrated',
      ...Array.from({ length: 30 }, (_, i) => `?stage=attacker-key-${i}`),
    ];
    for (const q of badQueries) {
      const res = await app.inject({ url: `/v2/pairs${q}`, headers: { host } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        error: 'bad_request',
        message: 'stage must be new, near_grad, or migrated.',
      });
    }
    // Invalid stages must never trigger buildPairsAsync / populate pairsCache or pairsJobs.
    expect(ctxSpy).not.toHaveBeenCalled();
  });
});

describe('2. Malformed cookie handling & WS slot leak prevention (malformed-cookie-slot-leak)', () => {
  it('readCookie returns undefined instead of throwing URIError, and /v1/me returns 401 (never 500)', async () => {
    const reqWith = (cookie: string) => ({ headers: { cookie } }) as unknown as FastifyRequest;
    expect(readCookie(reqWith('eko_session=%'))).toBeUndefined();
    expect(readCookie(reqWith('eko_session=%E0%A4%A'))).toBeUndefined();
    expect(readCookie(reqWith('other=1; eko_session=%ZZ'))).toBeUndefined();
    expect(readCookie(reqWith('eko_session=valid%2Dtoken'))).toBe('valid-token');

    const { app } = makeServer();
    const res = await app.inject({ url: '/v1/me', headers: { host, cookie: 'eko_session=%' } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('wallet_auth_required');
  });

  it('does not leak WS perAddress slots on malformed cookies or if session lookup throws', async () => {
    const { app, edge, accounts } = makeServer();
    await registerRealtime(app, edge, { accounts, maxPerAddress: 2 });
    await app.ready();

    // Repeated connect + close with a malformed cookie must never exhaust maxPerAddress (2).
    for (let i = 0; i < 6; i++) {
      const got: { t: string; session?: string }[] = [];
      let closed!: Promise<void>;
      const ws = await app.injectWS('/v1/ws', { headers: { host, cookie: 'eko_session=%' } }, {
        onInit: (s) => {
          closed = new Promise<void>(r => s.on('close', () => r()));
          s.on('message', (m: Buffer) => got.push(JSON.parse(m.toString('utf8'))));
        },
      });
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'ping' }));
      await new Promise(r => setTimeout(r, 20));
      expect(got.some(m => m.t === 'pong')).toBe(true);
      const hello = got.find(m => m.t === 'hello');
      if (hello) expect(hello.session).toBe('anon');
      ws.terminate();
      await closed;
      await new Promise(r => setTimeout(r, 15));
    }

    // Even if accounts.bySession throws on a connection, slot accounting must not leak.
    const spy = vi.spyOn(accounts, 'bySession').mockImplementationOnce(() => { throw new Error('db hiccup'); });
    try {
      const badWs = await app.injectWS('/v1/ws', { headers: { host, cookie: 'eko_session=abc' } });
      badWs.terminate();
    } catch { /* expected if handler throws */ }
    await new Promise(r => setTimeout(r, 20));
    expect(spy).toHaveBeenCalledTimes(1);

    // All 2 slots should still be available right now.
    const open = async () => {
      const got: string[] = [];
      const ws = await app.injectWS('/v1/ws', { headers: { host } }, {
        onInit: (s) => { s.on('message', (m: Buffer) => got.push(JSON.parse(m.toString('utf8')).t)); },
      });
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'ping' }));
      await new Promise(r => setTimeout(r, 20));
      return { ws, got };
    };
    const s1 = await open();
    const s2 = await open();
    expect(s1.got).toContain('pong');
    expect(s2.got).toContain('pong');
    s1.ws.terminate();
    s2.ws.terminate();
  });
});

describe('3. WS backpressure eviction & inbound flood limit (ws-autopong-unbounded-memory-dos)', () => {
  it('closes slow consumers with 1008 slow and skips writing when bufferedAmount exceeds MAX_BUFFERED_BYTES', async () => {
    let clock = 1_700_000_100_000;
    const { app, edge, tracker } = makeServer({}, () => clock);
    const realtime = await registerRealtime(app, edge, { now: () => clock });
    const coin = makeCoin(1, 'SLOW', { ts: 1_700_000_000 });
    tracker.coins.set(coin.token.toLowerCase(), coin);

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = `${address.replace(/^http/, 'ws')}/v1/ws`;

    const client = new WebSocket(wsUrl);
    const received: unknown[] = [];
    const closed = new Promise<{ code: number; reason: string }>(resolve => {
      client.on('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    const opened = new Promise<void>(resolve => client.on('open', () => resolve()));
    client.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8'))));
    await opened;

    client.send(JSON.stringify({ op: 'sub', ch: ['radar'] }));
    await new Promise(r => setTimeout(r, 30));
    expect(received.some(m => (m as { t?: string; ch?: string }).t === 'ack' && (m as { ch?: string }).ch === 'radar')).toBe(true);
    received.length = 0;

    // Simulate a stalled slow consumer on the server-side socket.
    const serverSockets = [...app.websocketServer.clients];
    expect(serverSockets).toHaveLength(1);
    const serverWs = serverSockets[0]!;
    Object.defineProperty(serverWs, 'bufferedAmount', { get: () => MAX_BUFFERED_BYTES + 1, configurable: true });
    const sendSpy = vi.spyOn(serverWs, 'send');

    clock += 3000;
    realtime.publish();

    const closeEv = await closed;
    expect(closeEv.code).toBe(1008);
    expect(closeEv.reason).toBe('slow');
    expect(sendSpy).not.toHaveBeenCalled();
    expect(received).toEqual([]);
  });

  it('closes a socket with 1008 rate_limited when inbound messages exceed INBOUND_MSG_MAX per INBOUND_WINDOW_MS', async () => {
    let clock = 1_700_000_200_000;
    const { app, edge } = makeServer({}, () => clock);
    await registerRealtime(app, edge, { now: () => clock });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = `${address.replace(/^http/, 'ws')}/v1/ws`;

    // Staying within limit across window boundaries stays open.
    const good = new WebSocket(wsUrl);
    await new Promise<void>(r => good.on('open', () => r()));
    let pongs = 0;
    good.on('message', (raw) => { if (JSON.parse(raw.toString('utf8')).t === 'pong') pongs++; });
    for (let i = 0; i < INBOUND_MSG_MAX; i++) good.send(JSON.stringify({ op: 'ping' }));
    await new Promise(r => setTimeout(r, 40));
    expect(pongs).toBe(INBOUND_MSG_MAX);
    expect(good.readyState).toBe(WebSocket.OPEN);

    // Advancing past window resets the counter so another message still succeeds.
    clock += INBOUND_WINDOW_MS + 1;
    good.send(JSON.stringify({ op: 'ping' }));
    await new Promise(r => setTimeout(r, 25));
    expect(pongs).toBe(INBOUND_MSG_MAX + 1);
    expect(good.readyState).toBe(WebSocket.OPEN);
    good.close();

    // Exceeding INBOUND_MSG_MAX inside one window closes with 1008 rate_limited.
    const flooder = new WebSocket(wsUrl);
    const floodClosed = new Promise<{ code: number; reason: string }>(resolve => {
      flooder.on('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    await new Promise<void>(r => flooder.on('open', () => r()));
    for (let i = 0; i < INBOUND_MSG_MAX + 5; i++) {
      if (flooder.readyState === WebSocket.OPEN) flooder.send('not-json');
    }
    const ev = await floodClosed;
    expect(ev.code).toBe(1008);
    expect(ev.reason).toBe('rate_limited');
  });
});

describe('4. smart-buyers memoization, per-IP rate limit, and lowercase-only index lookup (uncached-cpu-dos)', () => {
  it('queries index with lowercase keys only (no fallback getAddress lookup per trade)', () => {
    const router = A(0x707);
    const protocol = A(0x9e0);
    const alice = A(0xa11ce);
    const c1 = makeCoin(1, 'ONE', { graduated: true, ts: 1_800_000_100 });
    const c2 = makeCoin(2, 'TWO', { graduated: true, ts: 1_800_000_200 });
    const target = makeCoin(3, 'LIVE', { ts: 1_800_000_500 });
    addTrade(c1, alice, router, 'buy', 0.5, 10);
    addTrade(c2, alice, router, 'buy', 0.5, 15);
    addTrade(target, alice, router, 'buy', 0.75, 20);
    // Add 25 trades from non-indexed mixed-case wallets.
    for (let i = 0; i < 25; i++) addTrade(target, A(0x2000 + i), router, 'buy', 0.1, 30 + i);

    const excluded = new Set([protocol.toLowerCase(), router.toLowerCase()]);
    const idx = indexRepeatEarlyBuyers([c1, c2], () => excluded);
    const getSpy = vi.spyOn(idx, 'get');

    const buyers = smartBuyersInCoin(target, idx, excluded);
    expect(buyers).toHaveLength(1);
    expect(buyers[0]!.wallet).toBe(alice);
    // Exactly one lookup per trade (26 trades -> 26 calls, never 51 with checksum fallback), all strictly lowercase.
    expect(getSpy).toHaveBeenCalledTimes(26);
    for (const [arg] of getSpy.mock.calls) {
      expect(arg).toBe(arg.toLowerCase());
    }
  });

  it('memoizes smart-buyers per coin until activity or index TTL changes, and enforces 120/min per-IP rate limit', async () => {
    const router = A(0x707);
    const protocol = A(0x9e0);
    const alice = A(0xa11ce);
    const T0 = 1_800_000_000;
    const c1 = makeCoin(1, 'ONE', { graduated: true, ts: T0 + 100 });
    const c2 = makeCoin(2, 'TWO', { graduated: true, ts: T0 + 200 });
    const target = makeCoin(3, 'LIVE', { ts: T0 + 500 });
    addTrade(c1, alice, router, 'buy', 0.5, 15);
    addTrade(c2, alice, router, 'buy', 0.5, 25);
    addTrade(target, alice, router, 'buy', 0.75, 40);

    const map = new Map<string, CoinState>([
      [c1.token.toLowerCase(), c1],
      [c2.token.toLowerCase(), c2],
      [target.token.toLowerCase(), target],
    ]);
    let nowSec = T0 + 1000;
    const excludedFn = vi.fn(() => [protocol, router]);
    const edge = {
      ctx: () => ({ nowSec, head: 42_000, hypeUsd: 3000 }),
      tracker: { coins: map, coin: (a: string) => map.get(a.toLowerCase()) },
      chain: {
        excluded: excludedFn,
        profile: {
          sniperBlocks: 35,
          name: 'Robinhood Chain',
          text: { launches: 'launches' },
          playbooks: { bundle_dump: { firstBlocks: 35, fundingWindowH: 24, minWallets: 3 } },
        },
      },
    } as unknown as Edge;

    const app = Fastify();
    apps.push(app);
    walletTagsFeature.register({ app, edge });

    // First call builds smartIndex (calls excluded for qualifying coins c1, c2) + smartBuyersInCoin for target.
    const r1 = await app.inject({ url: `/v2/coins/${target.token}/smart-buyers`, remoteAddress: '10.0.0.1' });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().buyers[0].netNativeSpent).toBe(0.75);
    const callsAfterFirst = excludedFn.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // Repeated calls with unchanged activity & within TTL hit the WeakMap memo -> zero recomputation.
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ url: `/v2/coins/${target.token}/smart-buyers`, remoteAddress: '10.0.0.1' });
      expect(r.statusCode).toBe(200);
      expect(r.json().buyers[0].netNativeSpent).toBe(0.75);
    }
    expect(excludedFn).toHaveBeenCalledTimes(callsAfterFirst);

    // New trade mutates activityKey -> invalidates per-coin memo and recomputes.
    addTrade(target, alice, router, 'buy', 0.25, 60);
    const rUpdated = await app.inject({ url: `/v2/coins/${target.token}/smart-buyers`, remoteAddress: '10.0.0.1' });
    expect(rUpdated.statusCode).toBe(200);
    expect(rUpdated.json().buyers[0].netNativeSpent).toBe(1);
    expect(excludedFn.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    // Per-IP rate limit: 120 requests/min from a fresh IP succeed, 121st returns 429; another IP still succeeds.
    for (let i = 0; i < 120; i++) {
      const r = await app.inject({ url: `/v2/coins/${target.token}/smart-buyers`, remoteAddress: '10.0.0.2' });
      expect(r.statusCode).toBe(200);
    }
    const limited = await app.inject({ url: `/v2/coins/${target.token}/smart-buyers`, remoteAddress: '10.0.0.2' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toBe('rate_limited');

    const otherIp = await app.inject({ url: `/v2/coins/${target.token}/smart-buyers`, remoteAddress: '10.0.0.3' });
    expect(otherIp.statusCode).toBe(200);
  });
});

describe('5. WatchStream.waiters cleanup on timeout and abort (watch-waiters-leak-dos)', () => {
  it('removes finished waiters and abort listeners after timeout and after abort', async () => {
    const { edge } = makeServer();
    const watch = new WatchStream(edge);

    try {
      // Timeout path: repeated timed-out reads leave zero dead callbacks in waiters.
      const reusable = new AbortController();
      const removeSpy = vi.spyOn(reusable.signal, 'removeEventListener');
      for (let i = 0; i < 5; i++) {
        const res = await watch.read({ waitSec: 0.015, signal: reusable.signal });
        expect(res.events).toEqual([]);
        expect(watch.waiting).toBe(0);
      }
      expect(removeSpy).toHaveBeenCalledTimes(5);

      // Abort path: aborting an active wait removes the waiter immediately.
      const ac = new AbortController();
      const pending = watch.read({ waitSec: 10, signal: ac.signal });
      // Let read() enter the wait promise.
      await new Promise(r => setTimeout(r, 10));
      expect(watch.waiting).toBe(1);
      ac.abort();
      const abortedRes = await pending;
      expect(abortedRes.events).toEqual([]);
      expect(watch.waiting).toBe(0);
    } finally {
      watch.stop();
    }
  });
});

describe('6. HTML responses carry strict CSP and security headers', () => {
  it('sets script-src self (without unsafe-inline) and framing/MIME defenses on landing and terminal HTML', async () => {
    const webDist = mkdtempSync(join(tmpdir(), 'eko-web-csp-'));
    const landingDist = mkdtempSync(join(tmpdir(), 'eko-landing-csp-'));
    try {
      writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><head><!--eko:head--></head><body>web</body></html>');
      writeFileSync(join(landingDist, 'index.html'), '<!doctype html><html><head><!--eko:head--></head><body>landing</body></html>');
      const { app } = makeServer({ webDist, landingDist });
      for (const url of ['/', '/radar']) {
        const res = await app.inject({ url });
        expect(res.statusCode).toBe(200);
        const csp = String(res.headers['content-security-policy'] ?? '');
        expect(csp).toContain("script-src 'self'");
        expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
        expect(csp).toContain("object-src 'none'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['x-frame-options']).toBe('DENY');
        expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
      }
    } finally {
      rmSync(webDist, { recursive: true, force: true });
      rmSync(landingDist, { recursive: true, force: true });
    }
  });
});

describe('7. Holder quality and pre-call analytics routes validate inputs and rate-limit per IP', () => {
  it('serves /v2/coins/:address/holder-quality and /precall, rejects bad params, and rate-limits at 120/min/IP', async () => {
    const T0 = 1_800_000_000;
    const { app, tracker } = makeServer({}, () => (T0 + 3600) * 1000);
    const coin = makeCoin(77, 'PRE', { ts: T0 });
    tracker.coins.set(coin.token.toLowerCase(), coin);

    const hq = await app.inject({ url: `/v2/coins/${coin.token}/holder-quality`, remoteAddress: '10.9.0.1' });
    expect(hq.statusCode).toBe(200);
    expect(hq.json()).toMatchObject({ version: 2, coin: coin.token, totalHolders: 0, realHolders: 0 });

    const pc = await app.inject({ url: `/v2/coins/${coin.token}/precall?at=${T0 + 1800}&windowMin=15`, remoteAddress: '10.9.0.1' });
    expect(pc.statusCode).toBe(200);
    expect(pc.json()).toMatchObject({ version: 2, coin: coin.token, callTs: T0 + 1800, windowMin: 15, preBuyers: 0 });

    expect((await app.inject({ url: `/v2/coins/${coin.token}/precall?at=abc`, remoteAddress: '10.9.0.1' })).statusCode).toBe(400);
    expect((await app.inject({ url: `/v2/coins/${coin.token}/precall?at=${T0 + 1800}&windowMin=999`, remoteAddress: '10.9.0.1' })).statusCode).toBe(400);
    expect((await app.inject({ url: `/v2/coins/${A(9999)}/holder-quality`, remoteAddress: '10.9.0.1' })).statusCode).toBe(404);

    // Exhaust 120/min per-IP analytics limiter on a dedicated IP.
    for (let i = 0; i < 120; i++) {
      expect((await app.inject({ url: `/v2/coins/${coin.token}/holder-quality`, remoteAddress: '10.9.0.2' })).statusCode).toBe(200);
    }
    expect((await app.inject({ url: `/v2/coins/${coin.token}/holder-quality`, remoteAddress: '10.9.0.2' })).statusCode).toBe(429);
    expect((await app.inject({ url: `/v2/coins/${coin.token}/holder-quality`, remoteAddress: '10.9.0.3' })).statusCode).toBe(200);
  });
});
