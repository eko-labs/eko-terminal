import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem';
import type { CoinState } from '../src/tracker.js';
import type { Edge } from '../src/service.js';
import { EARLY_BUY_WINDOW_SEC, indexRepeatEarlyBuyers, smartBuyersInCoin } from '../src/smart-wallets.js';
import walletTagsFeature from '../src/features/wallet_tags/index.js';

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const manager = A(0x9a1), launcher = A(0xfac), router = A(0x707), protocol = A(0x9e0);
const dev = A(0xde5), alice = A(0xa11ce), bob = A(0xb0b), carol = A(0xca701);
const T0 = 1_800_000_000, LAUNCH = 1000, e18 = 10n ** 18n, SUPPLY = 1_000_000_000n * e18;

let seq = 0;
function makeCoin(id: number, symbol: string, opts: { ts?: number; graduated?: boolean; netHype?: number; creator?: Address } = {}): CoinState {
  const token = A(0x5000 + id);
  const ts = opts.ts ?? T0 + id * 3600;
  return {
    launchpad: 'pons',
    key: null,
    flipped: false,
    supplyFromMints: false,
    launcher,
    manager,
    token,
    creator: opts.creator ?? dev,
    poolId: `0x${'0'.repeat(64)}`,
    quote: zeroAddress,
    supply: SUPPLY,
    configId: 0n,
    firstBuyIn: 0n,
    firstBuyOut: 0n,
    feeRecipient: opts.creator ?? dev,
    feeLocked: false,
    block: LAUNCH,
    ts,
    tx: `0x${'0'.repeat(64)}`,
    trades: [],
    netHype: opts.netHype ?? 0,
    sqrtPriceX96: null,
    graduated: opts.graduated ?? false,
    name: symbol,
    symbol,
    flows: [{ tx: `0x${'0'.repeat(64)}`, block: LAUNCH, ts, from: zeroAddress, to: manager.toLowerCase(), value: SUPPLY }],
  } as CoinState;
}

function addTrade(c: CoinState, wallet: Address, side: 'buy' | 'sell', eth: number, offsetSec: number, millions = 10): Hex {
  const tx = keccak256(toHex(`smart-tx-${seq++}`));
  const ts = c.ts + offsetSec;
  const block = c.block + Math.max(0, offsetSec);
  const value = BigInt(millions) * 1_000_000n * e18;
  c.trades.push({ ts, block, tx, sender: router, side, hype: eth, tokens: millions * 1e6, priceHype: eth / (millions * 1e6) });
  c.netHype += side === 'buy' ? eth : -eth;
  const pool = manager.toLowerCase(), w = wallet.toLowerCase(), r = router.toLowerCase();
  const hops: [string, string][] = side === 'buy' ? [[pool, r], [r, w]] : [[w, r], [r, pool]];
  for (const [from, to] of hops) c.flows.push({ tx, block, ts, from, to, value });
  return tx;
}

const excludedOf = () => new Set([protocol.toLowerCase(), router.toLowerCase()]);

describe('smart-wallets repeat early buyer indexing', () => {
  it('indexes wallets with >= 2 early buys in graduated or active positive coins and excludes dev/protocol/late buys', () => {
    const c1 = makeCoin(1, 'ALPHA', { graduated: true, ts: T0 + 1000 });
    const c2 = makeCoin(2, 'BETA', { graduated: true, ts: T0 + 2000 });
    const c3 = makeCoin(3, 'GAMMA', { graduated: false, ts: T0 + 3000 }); // active with >= 10 trades & positive netHype
    const c4 = makeCoin(4, 'DUD', { graduated: false, ts: T0 + 4000 }); // not graduated, < 10 trades

    // Alice buys early in c1, c2, and c3 (3 hits, even with multiple buys in c1 -> counts once per coin)
    addTrade(c1, alice, 'buy', 0.5, 30);
    addTrade(c1, alice, 'buy', 0.25, 120);
    addTrade(c2, alice, 'buy', 0.8, 300);
    addTrade(c3, alice, 'buy', 1.0, 60);

    // Bob buys early in c1, late (after 15m) in c2, early in non-qualifying c4 -> only 1 hit (excluded)
    addTrade(c1, bob, 'buy', 0.4, 45);
    addTrade(c2, bob, 'buy', 0.4, EARLY_BUY_WINDOW_SEC + 1);
    addTrade(c4, bob, 'buy', 0.4, 20);

    // Dev and protocol buy early in c1 and c2 -> must always be excluded
    addTrade(c1, dev, 'buy', 1.0, 1);
    addTrade(c2, dev, 'buy', 1.0, 1);
    addTrade(c1, protocol, 'buy', 1.0, 5);
    addTrade(c2, protocol, 'buy', 1.0, 5);

    // Fill c3 to >= 10 trades with positive netHype
    for (let i = 0; i < 9; i++) addTrade(c3, A(0x9000 + i), 'buy', 0.1, 2000 + i * 10);

    const idx = indexRepeatEarlyBuyers([c1, c2, c3, c4], excludedOf);
    expect(idx.size).toBe(1);
    const aliceHit = idx.get(alice.toLowerCase());
    expect(aliceHit).toEqual({
      wallet: alice,
      graduatedHits: 3,
      recentSymbols: ['GAMMA', 'BETA', 'ALPHA'],
    });
    expect(idx.has(bob.toLowerCase())).toBe(false);
    expect(idx.has(dev.toLowerCase())).toBe(false);
    expect(idx.has(protocol.toLowerCase())).toBe(false);
  });

  it('finds up to 5 indexed buyers in a target coin sorted by hits then net native spent', () => {
    const coins: CoinState[] = [];
    const traders = [alice, bob, carol, A(0x101), A(0x102), A(0x103)];
    // Give alice 3 graduated hits; the other five get 2 graduated hits each
    for (let i = 0; i < 3; i++) {
      const c = makeCoin(10 + i, `G${i}`, { graduated: true, ts: T0 + i * 1000 });
      addTrade(c, alice, 'buy', 0.5, 30);
      if (i < 2) for (const w of traders.slice(1)) addTrade(c, w, 'buy', 0.2, 60);
      coins.push(c);
    }
    const idx = indexRepeatEarlyBuyers(coins, excludedOf);

    const target = makeCoin(99, 'TARGET', { ts: T0 + 10_000 });
    addTrade(target, alice, 'buy', 1.5, 10);
    addTrade(target, alice, 'sell', 0.4, 50); // net 1.1
    addTrade(target, bob, 'buy', 2.0, 20); // net 2.0
    addTrade(target, carol, 'buy', 0.3, 30); // net 0.3
    addTrade(target, A(0x101), 'buy', 1.2, 40);
    addTrade(target, A(0x102), 'buy', 0.9, 50);
    addTrade(target, A(0x103), 'buy', 0.1, 60); // 6th buyer, should be cut by cap of 5

    const found = smartBuyersInCoin(target, idx, excludedOf());
    expect(found).toHaveLength(5);
    expect(found[0]).toEqual({
      wallet: alice,
      graduatedHits: 3,
      recentSymbols: ['G2', 'G1', 'G0'],
      netNativeSpent: 1.1,
    });
    expect(found[1]!.wallet).toBe(bob);
    expect(found[1]!.netNativeSpent).toBe(2);
    expect(found.map(b => b.wallet)).not.toContain(A(0x103));
  });
});

describe('GET /v2/coins/:address/smart-buyers', () => {
  it('serves cached repeat early buyers and handles 400/404 cleanly', async () => {
    const c1 = makeCoin(1, 'ONE', { graduated: true, ts: T0 + 100 });
    const c2 = makeCoin(2, 'TWO', { graduated: true, ts: T0 + 200 });
    const target = makeCoin(3, 'LIVE', { ts: T0 + 500 });
    addTrade(c1, alice, 'buy', 0.5, 15);
    addTrade(c2, alice, 'buy', 0.5, 25);
    addTrade(target, alice, 'buy', 0.75, 40);

    const map = new Map<string, CoinState>([
      [c1.token.toLowerCase(), c1],
      [c2.token.toLowerCase(), c2],
      [target.token.toLowerCase(), target],
    ]);
    let nowSec = T0 + 1000;
    const edge = {
      ctx: () => ({ nowSec, head: 42_000, hypeUsd: 3000 }),
      tracker: { coins: map, coin: (a: string) => map.get(a.toLowerCase()) },
      chain: {
        excluded: () => [protocol],
        profile: {
          sniperBlocks: 35,
          name: 'Robinhood Chain',
          text: { launches: 'launches' },
          playbooks: { bundle_dump: { firstBlocks: 35, fundingWindowH: 24, minWallets: 3 } },
        },
      },
    } as unknown as Edge;

    const app = Fastify();
    walletTagsFeature.register({ app, edge });

    const ok = await app.inject(`/v2/coins/${target.token}/smart-buyers`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      version: 1,
      coin: target.token,
      asOfBlock: 42_000,
      buyers: [{ wallet: alice, graduatedHits: 2, recentSymbols: ['TWO', 'ONE'], netNativeSpent: 0.75 }],
    });

    // Adding a third graduated coin inside the 60s cache window stays cached until TTL expires.
    const c3 = makeCoin(4, 'THREE', { graduated: true, ts: T0 + 300 });
    addTrade(c3, alice, 'buy', 0.5, 10);
    map.set(c3.token.toLowerCase(), c3);
    nowSec += 30;
    expect((await app.inject(`/v2/coins/${target.token}/smart-buyers`)).json().buyers[0].graduatedHits).toBe(2);

    // After 60s TTL, cache refreshes and sees the 3rd graduated hit.
    nowSec += 35;
    expect((await app.inject(`/v2/coins/${target.token}/smart-buyers`)).json().buyers[0].graduatedHits).toBe(3);

    expect((await app.inject('/v2/coins/bad/smart-buyers')).statusCode).toBe(400);
    expect((await app.inject(`/v2/coins/${A(0xdead)}/smart-buyers`)).statusCode).toBe(404);
    await app.close();
  });
});
