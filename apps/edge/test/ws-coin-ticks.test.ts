import { afterEach, describe, expect, it, vi } from 'vitest';
import { zeroAddress, type Address, type Hex } from 'viem';
import type { FastifyInstance } from 'fastify';
import { loadElysiumRegistry } from '@eko/chain';
import { FlowSchema, TickSchema, VerdictSchema, WsServerSchema, type WsServer } from '@eko/shared';
import { Tracker, type CoinState, type Rpc } from '../src/tracker.js';
import { Edge } from '../src/service.js';
import { HypeUsd } from '../src/hype.js';
import { buildServer } from '../src/server.js';
import { registerRealtime } from '../src/ws.js';
import type { Probed } from '../src/assess.js';

const registry = loadElysiumRegistry();
const host = 'eko.test';
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map(a => a.close()));
});

function addr(n: number): Address {
  return `0x${n.toString(16).padStart(40, '0')}` as Address;
}

function txHash(n: number): Hex {
  return `0x${n.toString(16).padStart(64, '0')}` as Hex;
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
    tx: txHash(n),
    trades: [
      { ts: ts + 5, block: 101 + n, tx: txHash(1000 + n), sender: addr(0x5000 + n), side: 'buy', hype: 1.5, tokens: 15_000, priceHype: 0.0001 },
    ],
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

function makeProbe(coin: CoinState, block: number, atMs: number, status: 'sellable' | 'sell_failed' = 'sellable'): Probed {
  return {
    block,
    at: new Date(atMs).toISOString(),
    name: coin.name ?? 'Token',
    symbol: coin.symbol ?? 'TKN',
    key: null,
    config: null,
    currentBuyFeePips: null,
    probe: status === 'sellable'
      ? { method: 'sell-check-1', venue: 'pons_curve', routeId: `pons_curve:${coin.curve?.address.toLowerCase() ?? coin.token.toLowerCase()}`, block: String(block), sizeWei: (10n ** 18n).toString(), status: 'sellable', reason: null, spentWei: (10n ** 18n).toString(), tokens: (1000n * 10n ** 18n).toString(), returnedWei: (95n * 10n ** 16n).toString(), quotedSellWei: (95n * 10n ** 16n).toString(), exitCostPct: 5, revert: null, requests: 1 }
      : { method: 'sell-check-1', venue: 'pons_curve', routeId: `pons_curve:${coin.curve?.address.toLowerCase() ?? coin.token.toLowerCase()}`, block: String(block), sizeWei: (10n ** 18n).toString(), status: 'sell_failed', reason: 'sell_reverted', spentWei: (10n ** 18n).toString(), tokens: (1000n * 10n ** 18n).toString(), returnedWei: '0', quotedSellWei: '0', exitCostPct: 100, revert: '0x08c379a0', requests: 1 },
    probeUsd: 1000,
    tips: {},
  };
}

async function setup(initialMs = 1_700_000_100_000, price = '25') {
  let clock = initialMs;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
  const tracker = new Tracker(rpc, registry);
  tracker.head = 1000n;
  const hype = new HypeUsd(async () => new Response(JSON.stringify({ HYPE: price })));
  await hype.get();
  const edge = new Edge(tracker, rpc, registry, hype, { now });
  const app = buildServer(edge);
  apps.push(app);
  const realtime = await registerRealtime(app, edge, { now });
  await app.ready();
  return { app, edge, tracker, realtime, now, advance };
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

describe('WebSocket live coin ticks, verdicts & flow streaming', () => {
  it('does zero work when no client is subscribed to any coin or flow channel', async () => {
    const { edge, tracker, realtime } = await setup();
    const coin = makeCoin(1);
    tracker.coins.set(coin.token.toLowerCase(), coin);

    const ctxSpy = vi.spyOn(edge, 'ctx');
    const assessSpy = vi.spyOn(edge, 'assessment');
    const excludedSpy = vi.spyOn(edge.chain, 'excluded');

    realtime.publish();

    expect(ctxSpy).not.toHaveBeenCalled();
    expect(assessSpy).not.toHaveBeenCalled();
    expect(excludedSpy).not.toHaveBeenCalled();
  });

  it('streams TickSchema ticks without replaying history, scales by unitScale & hypeUsd, caps at 25/tick, and pushes verdict changes', async () => {
    const { app, edge, tracker, realtime, now } = await setup(1_700_000_100_000, '20');
    // Use 9 decimals to verify unitScale(coin) = 1e-9 is applied identically to barsFromTrades.
    const coin = makeCoin(1, { decimals: 9 });
    const coinAddr = coin.token.toLowerCase();
    tracker.coins.set(coinAddr, coin);

    const { ws, drain } = await openSocket(app);
    ws.send(JSON.stringify({ op: 'sub', ch: [`coin:${coinAddr}`] }));
    expect(await drain()).toEqual([{ t: 'ack', ch: `coin:${coinAddr}`, seq: 0 }]);

    // First publish with no new swaps -> does NOT replay the existing historical trade.
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Append a new trade -> emits one TickSchema-valid tick with exact unitScale and hypeUsd scaling.
    coin.trades.push({
      ts: 1_700_000_105,
      block: 1001,
      tx: txHash(2001),
      sender: addr(0x5555),
      side: 'buy',
      hype: 2.5,
      tokens: 10_000,
      priceHype: 500, // 500 * 20 * 1e-9 = 1e-5 USD
    });
    realtime.publish();
    const tickMsgs = await drain();
    expect(tickMsgs).toHaveLength(1);
    const ev1 = tickMsgs[0]!;
    expect(ev1).toMatchObject({
      t: 'ev',
      ch: `coin:${coinAddr}`,
      seq: 1,
      ts: 1_700_000_105_000,
      kind: 'tick',
    });
    if (ev1.t === 'ev' && ev1.ch.startsWith('coin:') && ev1.kind === 'tick') {
      const tick = TickSchema.parse(ev1.data);
      expect(tick.ts).toBe(1_700_000_105);
      expect(tick.price).toBeCloseTo(500 * 20 * 1e-9, 12);
      expect(tick.volumeUsd).toBeCloseTo(2.5 * 20, 12);
      expect(tick.block).toBe(1001);
    }

    // No new swaps -> emits nothing.
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Burst of 30 new swaps -> capped at newest 25 ticks, contiguous seq 2..26.
    for (let i = 1; i <= 30; i++) {
      coin.trades.push({
        ts: 1_700_000_110 + i,
        block: 1001 + i,
        tx: txHash(3000 + i),
        sender: addr(0x5556),
        side: i % 2 === 0 ? 'sell' : 'buy',
        hype: 0.1 * i,
        tokens: 1000,
        priceHype: 500 + i,
      });
    }
    realtime.publish();
    const burst = await drain();
    expect(burst).toHaveLength(25);
    expect(burst.map(m => (m.t === 'ev' ? m.seq : -1))).toEqual(Array.from({ length: 25 }, (_, i) => i + 2));
    const firstBurst = burst[0]!;
    const lastBurst = burst.at(-1)!;
    expect(firstBurst.t === 'ev' && firstBurst.kind === 'tick' ? firstBurst.data.ts : 0).toBe(1_700_000_116);
    expect(lastBurst.t === 'ev' && lastBurst.kind === 'tick' ? lastBurst.data.ts : 0).toBe(1_700_000_140);

    // Probe lands -> assessment produces a verdict -> emits verdict event with seq 27.
    edge.probes.set(coinAddr, makeProbe(coin, 1035, now(), 'sellable'));
    tracker.head = 1035n;
    realtime.publish();
    const verdictMsgs1 = await drain();
    expect(verdictMsgs1).toHaveLength(1);
    const vEv1 = verdictMsgs1[0]!;
    expect(vEv1).toMatchObject({ t: 'ev', ch: `coin:${coinAddr}`, seq: 27, kind: 'verdict' });
    if (vEv1.t === 'ev' && vEv1.kind === 'verdict') {
      const parsed = VerdictSchema.parse(vEv1.data);
      expect(parsed.asOfBlock).toBe(1035);
      expect(parsed.level).toBe('clear');
    }

    // Unchanged verdict -> emits nothing.
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Verdict changes (honeypot sell_failed at new block) -> emits new verdict with seq 28.
    edge.probes.set(coinAddr, makeProbe(coin, 1040, now() + 1000, 'sell_failed'));
    tracker.head = 1040n;
    realtime.publish();
    const verdictMsgs2 = await drain();
    expect(verdictMsgs2).toHaveLength(1);
    const vEv2 = verdictMsgs2[0]!;
    expect(vEv2).toMatchObject({ t: 'ev', ch: `coin:${coinAddr}`, seq: 28, kind: 'verdict' });
    if (vEv2.t === 'ev' && vEv2.kind === 'verdict') {
      const parsed = VerdictSchema.parse(vEv2.data);
      expect(parsed.asOfBlock).toBe(1040);
      expect(parsed.level).toBe('danger');
    }

    // Unsubscribing cleans up state and stops all work.
    ws.send(JSON.stringify({ op: 'unsub', ch: [`coin:${coinAddr}`] }));
    await drain();
    const ctxSpy = vi.spyOn(edge, 'ctx');
    const assessSpy = vi.spyOn(edge, 'assessment');
    coin.trades.push({
      ts: 1_700_000_200,
      block: 1041,
      tx: txHash(4001),
      sender: addr(0x5557),
      side: 'buy',
      hype: 1,
      tokens: 1000,
      priceHype: 600,
    });
    realtime.publish();
    expect(ctxSpy).not.toHaveBeenCalled();
    expect(assessSpy).not.toHaveBeenCalled();
    expect(await drain()).toEqual([]);

    // Re-subscribing records the current tail (does NOT replay trade 4001) and keeps contiguous seq.
    ws.send(JSON.stringify({ op: 'sub', ch: [`coin:${coinAddr}`] }));
    expect(await drain()).toEqual([{ t: 'ack', ch: `coin:${coinAddr}`, seq: 28 }]);
    realtime.publish();
    expect(await drain()).toEqual([]);

    coin.trades.push({
      ts: 1_700_000_205,
      block: 1042,
      tx: txHash(4002),
      sender: addr(0x5558),
      side: 'sell',
      hype: 0.5,
      tokens: 500,
      priceHype: 580,
    });
    realtime.publish();
    const reTick = await drain();
    expect(reTick).toHaveLength(1);
    expect(reTick[0]).toMatchObject({ t: 'ev', ch: `coin:${coinAddr}`, seq: 29, kind: 'tick', data: { ts: 1_700_000_205, block: 1042 } });

    ws.terminate();
  });

  it('streams flow:<addr> FlowSchema updates for 5m/1h/24h on activity changes, throttles to 2000ms, and cleans up on close', async () => {
    const { app, edge, tracker, realtime, advance } = await setup(1_700_000_100_000, '25');
    const coin = makeCoin(2);
    const coinAddr = coin.token.toLowerCase();
    tracker.coins.set(coinAddr, coin);

    const { ws, drain } = await openSocket(app);
    ws.send(JSON.stringify({ op: 'sub', ch: [`flow:${coinAddr}`] }));
    expect(await drain()).toEqual([{ t: 'ack', ch: `flow:${coinAddr}`, seq: 0 }]);

    // No activity change since sub -> emits nothing.
    realtime.publish();
    expect(await drain()).toEqual([]);

    // New trade arrives -> emits 5m, 1h, 24h FlowSchema updates with contiguous seq 1..3.
    const trader = addr(0x7001).toLowerCase();
    const tx1 = txHash(5001);
    coin.trades.push({ ts: 1_700_000_100, block: 1001, tx: tx1, sender: addr(0x9999), side: 'buy', hype: 4, tokens: 40_000, priceHype: 0.0001 });
    coin.flows.push({ tx: tx1, block: 1001, ts: 1_700_000_100, from: coin.manager.toLowerCase(), to: trader, value: 40_000n * 10n ** 18n });
    realtime.publish();
    const flowBatch1 = await drain();
    expect(flowBatch1).toHaveLength(3);
    const windows1: string[] = [];
    for (let i = 0; i < flowBatch1.length; i++) {
      const m = flowBatch1[i]!;
      expect(m).toMatchObject({ t: 'ev', ch: `flow:${coinAddr}`, seq: i + 1, kind: 'flow' });
      if (m.t === 'ev' && m.kind === 'flow') {
        const parsed = FlowSchema.parse(m.data);
        windows1.push(parsed.window);
        expect(parsed.activity?.buys).toBeGreaterThanOrEqual(1);
        expect(parsed.activity?.buyUsd).toBeGreaterThan(0);
      }
    }
    expect(windows1).toEqual(['5m', '1h', '24h']);

    // Another trade within 2000ms throttle -> suppressed.
    advance(1500);
    const tx2 = txHash(5002);
    coin.trades.push({ ts: 1_700_000_101, block: 1002, tx: tx2, sender: addr(0x9999), side: 'sell', hype: 2, tokens: 20_000, priceHype: 0.0001 });
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Past 2000ms throttle -> emits updated 5m/1h/24h flows with seq 4..6.
    advance(600);
    realtime.publish();
    const flowBatch2 = await drain();
    expect(flowBatch2).toHaveLength(3);
    expect(flowBatch2.map(m => (m.t === 'ev' ? m.seq : -1))).toEqual([4, 5, 6]);
    const fiveMin = flowBatch2[0]!;
    if (fiveMin.t === 'ev' && fiveMin.kind === 'flow') {
      expect(fiveMin.data.activity?.sells).toBe(1);
      expect(fiveMin.data.activity?.sellUsd).toBeCloseTo(50, 2);
    }

    // No further activity changes past 2000ms -> emits nothing.
    advance(2500);
    realtime.publish();
    expect(await drain()).toEqual([]);

    // Socket close cleans up tracking map and stops all work.
    ws.terminate();
    await new Promise(r => setTimeout(r, 25));
    const ctxSpy = vi.spyOn(edge, 'ctx');
    const excludedSpy = vi.spyOn(edge.chain, 'excluded');
    coin.trades.push({ ts: 1_700_000_105, block: 1003, tx: txHash(5003), sender: addr(0x9999), side: 'buy', hype: 1, tokens: 10_000, priceHype: 0.0001 });
    advance(2500);
    realtime.publish();
    expect(ctxSpy).not.toHaveBeenCalled();
    expect(excludedSpy).not.toHaveBeenCalled();
  });
});
