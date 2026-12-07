import { afterEach, describe, expect, it, vi } from 'vitest';
import { zeroAddress, type Address, type Hex } from 'viem';
import type { FastifyInstance } from 'fastify';
import { loadElysiumRegistry } from '@eko/chain';
import { WsServerSchema, type WsServer } from '@eko/shared';
import { Tracker, type CoinState, type Rpc } from '../src/tracker.js';
import { Edge } from '../src/service.js';
import { HypeUsd } from '../src/hype.js';
import { buildServer } from '../src/server.js';
import { registerRealtime } from '../src/ws.js';

const registry = loadElysiumRegistry();
const host = 'eko.test';
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(a => a.close()));
});

function addr(n: number): Address {
  return `0x${n.toString(16).padStart(40, '0')}` as Address;
}

function makeCoin(n: number, opts: Partial<CoinState> = {}): CoinState {
  const token = addr(n);
  const ts = opts.ts ?? 1_700_000_000;
  return {
    launchpad: 'pons',
    key: null,
    flipped: false,
    supplyFromMints: false,
    launcher: addr(0x9991),
    manager: addr(0x9992),
    token,
    creator: addr(0x8881),
    poolId: `0x${'0'.repeat(64)}` as Hex,
    quote: zeroAddress,
    supply: 1_000_000_000n * 10n ** 18n,
    configId: 0n,
    firstBuyIn: 0n,
    firstBuyOut: 0n,
    feeRecipient: addr(0x7771),
    feeLocked: false,
    block: 100 + n,
    ts,
    tx: `0x${n.toString(16).padStart(64, '0')}` as Hex,
    trades: [{ ts: ts + 5, block: 101 + n, tx: `0x${(1000 + n).toString(16).padStart(64, '0')}` as Hex, sender: addr(0x5000 + n), side: 'buy', hype: 1.5, tokens: 15_000, priceHype: 0.0001 }],
    netHype: 2,
    sqrtPriceX96: null,
    graduated: false,
    name: `Token ${n}`,
    symbol: `TK${n}`,
    flows: [],
    curve: {
      address: addr(0x6000 + n),
      graduationThreshold: 100n * 10n ** 18n,
      realQuoteReserve: 10n * 10n ** 18n,
      realTokenReserve: 500_000_000n * 10n ** 18n,
    },
    ...opts,
  };
}

async function setup(initialMs = 1_700_000_100_000) {
  let clock = initialMs;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
  const tracker = new Tracker(rpc, registry);
  tracker.head = 1000n;
  const hype = new HypeUsd(async () => new Response(JSON.stringify({ price: '25' })));
  await hype.get();
  const edge = new Edge(tracker, rpc, registry, hype, { now });
  const app = buildServer(edge);
  apps.push(app);
  const realtime = await registerRealtime(app, edge, { now });
  await app.ready();
  return { app, edge, tracker, realtime, advance };
}

async function openSocket(app: FastifyInstance) {
  const messages: WsServer[] = [];
  const ws = await app.injectWS('/v1/ws', { headers: { host } }, {
    onInit: (s) => {
      s.on('message', (raw: Buffer) => {
        const parsed = WsServerSchema.parse(JSON.parse(raw.toString('utf8')));
        messages.push(parsed);
      });
    },
  });
  const drain = async () => {
    await new Promise(r => setTimeout(r, 25));
    return messages.splice(0, messages.length);
  };
  await drain(); // consume hello
  return { ws, drain };
}

describe('WebSocket delta streaming (radar & pairs)', () => {
  it('does zero work and emits nothing when no client is subscribed to radar or pairs', async () => {
    const { edge, tracker, realtime } = await setup();
    const coinA = makeCoin(1);
    tracker.coins.set(coinA.token.toLowerCase(), coinA);
    const ctxSpy = vi.spyOn(edge, 'ctx');
    const assessSpy = vi.spyOn(edge, 'assessment');

    realtime.publish();

    expect(ctxSpy).not.toHaveBeenCalled();
    expect(assessSpy).not.toHaveBeenCalled();
  });

  it('streams radar row_upsert only on changes, throttles to 2000ms, emits row_remove, and clears state on unsubscribe', async () => {
    const { app, edge, tracker, realtime, advance } = await setup();
    const coinA = makeCoin(1, { ts: 1_700_000_000 });
    const coinB = makeCoin(2, { ts: 1_700_000_010 });
    tracker.coins.set(coinA.token.toLowerCase(), coinA);
    tracker.coins.set(coinB.token.toLowerCase(), coinB);

    const { ws, drain } = await openSocket(app);
    ws.send(JSON.stringify({ op: 'sub', ch: ['radar'] }));
    const acks = await drain();
    expect(acks).toEqual([{ t: 'ack', ch: 'radar', seq: 0 }]);

    // Initial tick emits both coins.
    realtime.publish();
    const first = await drain();
    const firstEvents = first.filter((m): m is Extract<WsServer, { t: 'ev'; ch: 'radar'; kind: 'row_upsert' }> => m.t === 'ev' && m.ch === 'radar' && m.kind === 'row_upsert');
    expect(firstEvents.map(e => [e.kind, e.data.address, e.seq])).toEqual([
      ['row_upsert', coinB.token.toLowerCase(), 1],
      ['row_upsert', coinA.token.toLowerCase(), 2],
    ]);

    // Mutate coinA inside 2000ms throttle window -> suppressed.
    advance(1500);
    coinA.trades.push({ ts: 1_700_000_101, block: 1001, tx: `0x${(9001).toString(16).padStart(64, '0')}` as Hex, sender: addr(0x5555), side: 'buy', hype: 5, tokens: 20_000, priceHype: 0.00025 });
    coinA.netHype = 7;
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Past 2000ms throttle -> emits ONLY changed coinA (not unchanged coinB).
    advance(600);
    realtime.publish();
    const changed = await drain();
    const changedEvents = changed.filter((m): m is Extract<WsServer, { t: 'ev'; ch: 'radar'; kind: 'row_upsert' }> => m.t === 'ev' && m.ch === 'radar' && m.kind === 'row_upsert');
    expect(changedEvents).toHaveLength(1);
    expect(changedEvents[0]!.kind).toBe('row_upsert');
    expect(changedEvents[0]!.data.address).toBe(coinA.token.toLowerCase());
    expect(changedEvents[0]!.seq).toBe(3);

    // Another tick past 2000ms with no changes -> emits nothing.
    advance(2500);
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Remove coinB -> emits row_remove for coinB only.
    tracker.coins.delete(coinB.token.toLowerCase());
    advance(2500);
    realtime.publish();
    const removed = await drain();
    expect(removed).toEqual([
      expect.objectContaining({ t: 'ev', ch: 'radar', seq: 4, kind: 'row_remove', data: { address: coinB.token.toLowerCase() } }),
    ]);

    // Unsubscribe clears snapshot and stops work.
    ws.send(JSON.stringify({ op: 'unsub', ch: ['radar'] }));
    await drain();
    const ctxSpy = vi.spyOn(edge, 'ctx');
    advance(2500);
    realtime.publish();
    expect(ctxSpy).not.toHaveBeenCalled();
    expect(await drain()).toEqual([]);

    // Re-subscribing starts from a clean snapshot and emits current coins on next publish.
    ws.send(JSON.stringify({ op: 'sub', ch: ['radar'] }));
    const reAcks = await drain();
    expect(reAcks).toEqual([{ t: 'ack', ch: 'radar', seq: 4 }]);
    realtime.publish();
    const reInit = await drain();
    expect(reInit).toHaveLength(1);
    expect(reInit[0]).toMatchObject({ t: 'ev', ch: 'radar', seq: 5, kind: 'row_upsert', data: { address: coinA.token.toLowerCase() } });

    ws.terminate();
  });

  it('caps radar upserts to 40 per tick and drains the remainder on the next tick', async () => {
    const { app, tracker, realtime, advance } = await setup();
    for (let i = 1; i <= 55; i++) {
      const c = makeCoin(i, { ts: 1_700_000_000 + i });
      tracker.coins.set(c.token.toLowerCase(), c);
    }

    const { ws, drain } = await openSocket(app);
    ws.send(JSON.stringify({ op: 'sub', ch: ['radar'] }));
    await drain();

    realtime.publish();
    const batch1 = await drain();
    expect(batch1.filter(m => m.t === 'ev' && m.kind === 'row_upsert')).toHaveLength(40);
    expect(batch1.filter(m => m.t === 'ev' && m.kind === 'row_remove')).toHaveLength(0);

    advance(2500);
    realtime.publish();
    const batch2 = await drain();
    expect(batch2.filter(m => m.t === 'ev' && m.kind === 'row_upsert')).toHaveLength(15);
    expect(batch2.filter(m => m.t === 'ev' && m.kind === 'row_remove')).toHaveLength(0);

    // Steady state emits nothing.
    advance(2500);
    realtime.publish();
    expect(await drain()).toEqual([]);

    ws.terminate();
  });

  it('streams pairs pair_upsert on changes, emits pair_remove on column move and removal, and clears state on close', async () => {
    const { app, edge, tracker, realtime, advance } = await setup();
    const coinNew = makeCoin(10, {
      curve: { address: addr(0x6010), graduationThreshold: 100n * 10n ** 18n, realQuoteReserve: 10n * 10n ** 18n, realTokenReserve: 500n * 10n ** 18n },
    });
    const coinNear = makeCoin(11, {
      curve: { address: addr(0x6011), graduationThreshold: 100n * 10n ** 18n, realQuoteReserve: 75n * 10n ** 18n, realTokenReserve: 200n * 10n ** 18n },
    });
    const coinGrad = makeCoin(12, { graduated: true, graduatedTs: 1_700_000_050, curve: undefined });
    for (const c of [coinNew, coinNear, coinGrad]) tracker.coins.set(c.token.toLowerCase(), c);

    const { ws, drain } = await openSocket(app);
    ws.send(JSON.stringify({ op: 'sub', ch: ['pairs'] }));
    const acks = await drain();
    expect(acks).toEqual([{ t: 'ack', ch: 'pairs', seq: 0 }]);

    // Initial tick emits all 3 coins in their columns.
    realtime.publish();
    const init = (await drain()).filter((m): m is Extract<WsServer, { t: 'ev'; ch: 'pairs' }> => m.t === 'ev' && m.ch === 'pairs');
    expect(init).toHaveLength(3);
    expect(init.map(e => [e.kind, e.data.address, e.data.column])).toEqual([
      ['pair_upsert', coinNew.token.toLowerCase(), 'new'],
      ['pair_upsert', coinNear.token.toLowerCase(), 'near_grad'],
      ['pair_upsert', coinGrad.token.toLowerCase(), 'migrated'],
    ]);

    // No changes -> 0 events.
    advance(2500);
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Coin moves from near_grad -> migrated: emits pair_upsert (migrated) and pair_remove (near_grad).
    coinNear.graduated = true;
    coinNear.graduatedTs = 1_700_000_105;
    advance(2500);
    realtime.publish();
    const moved = (await drain()).filter((m): m is Extract<WsServer, { t: 'ev'; ch: 'pairs' }> => m.t === 'ev' && m.ch === 'pairs');
    expect(moved).toHaveLength(2);
    expect(moved[0]).toMatchObject({ kind: 'pair_upsert', data: { address: coinNear.token.toLowerCase(), column: 'migrated' } });
    expect(moved[1]).toMatchObject({ kind: 'pair_remove', data: { address: coinNear.token.toLowerCase(), column: 'near_grad' } });

    // Remove coinNew -> emits pair_remove with its previous column ('new').
    tracker.coins.delete(coinNew.token.toLowerCase());
    advance(2500);
    realtime.publish();
    const removed = (await drain()).filter((m): m is Extract<WsServer, { t: 'ev'; ch: 'pairs' }> => m.t === 'ev' && m.ch === 'pairs');
    expect(removed).toEqual([
      expect.objectContaining({ kind: 'pair_remove', data: { address: coinNew.token.toLowerCase(), column: 'new' } }),
    ]);

    // Close socket -> snapshot clears, publish does zero work.
    ws.terminate();
    await new Promise(r => setTimeout(r, 25));
    const ctxSpy = vi.spyOn(edge, 'ctx');
    advance(2500);
    realtime.publish();
    expect(ctxSpy).not.toHaveBeenCalled();
  });

  it('suppresses radar and pair row_upsert floods on minor native/USD oracle ticks while still emitting real trades', async () => {
    let usd = 25;
    let clock = 1_700_000_100_000;
    const now = () => clock;
    const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
    const tracker = new Tracker(rpc, registry);
    tracker.head = 1000n;
    const hype = new HypeUsd(async () => new Response(JSON.stringify({ HYPE: String(usd) })), 'https://price.test/info', 0);
    await hype.get();
    expect(hype.latest).toBe(25);
    const edge = new Edge(tracker, rpc, registry, hype, { now });
    const app = buildServer(edge);
    apps.push(app);
    const realtime = await registerRealtime(app, edge, { now });
    await app.ready();

    const coinA = makeCoin(20, { ts: 1_700_000_000 });
    tracker.coins.set(coinA.token.toLowerCase(), coinA);

    const { ws, drain } = await openSocket(app);
    ws.send(JSON.stringify({ op: 'sub', ch: ['radar', 'pairs'] }));
    await drain();

    // Initial tick emits both channels.
    realtime.publish();
    const init = await drain();
    expect(init.filter(m => m.t === 'ev' && m.kind === 'row_upsert')).toHaveLength(1);
    expect(init.filter(m => m.t === 'ev' && m.kind === 'pair_upsert')).toHaveLength(1);

    // Small 0.2% native/USD oracle jitter -> zero upserts on idle coin.
    usd = 25.05;
    await hype.get();
    expect(hype.latest).toBe(25.05);
    clock += 2500;
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Real trade on coinA -> emits immediately even if native/USD is flat.
    coinA.trades.push({ ts: 1_700_000_104, block: 1002, tx: `0x${(9002).toString(16).padStart(64, '0')}` as Hex, sender: addr(0x5556), side: 'buy', hype: 0.05, tokens: 500, priceHype: 0.000101 });
    clock += 2500;
    realtime.publish();
    const afterTrade = await drain();
    expect(afterTrade.filter(m => m.t === 'ev' && m.kind === 'row_upsert')).toHaveLength(1);
    expect(afterTrade.filter(m => m.t === 'ev' && m.kind === 'pair_upsert')).toHaveLength(1);

    ws.terminate();
  });
});
