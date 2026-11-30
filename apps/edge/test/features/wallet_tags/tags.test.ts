import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem';
import type { CoinState } from '../../../src/tracker.js';
import type { Edge } from '../../../src/service.js';
import type { HistoryStore } from '../../../src/history.js';
import { loadFeatures } from '../../../src/features/index.js';
import { markersBetween, walletTags, type FundingLookup, type TagOptions } from '../../../src/features/wallet_tags/tags.js';
import feature, { MAX_MARKERS } from '../../../src/features/wallet_tags/index.js';

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const token = A(0x70c), manager = A(0x9a1), launcher = A(0xfac), router = A(0x707), protocol = A(0x9e0);
const dev = A(0xde5), snipe1 = A(0x5a1), snipe2 = A(0x5a2), late = A(0x1a7e), whale = A(0xb16), funded = A(0xf00d), friend = A(0xf00e), boss = A(0xb055);
const LAUNCH = 1000, T0 = 1_800_000_000, e18 = 10n ** 18n, SUPPLY = 1_000_000_000n * e18;

function coin(): CoinState {
  return { launchpad: 'pons', key: null, flipped: false, supplyFromMints: false, launcher, manager, token, creator: dev, poolId: `0x${'0'.repeat(64)}`, quote: zeroAddress,
    supply: SUPPLY, configId: 0n, firstBuyIn: 0n, firstBuyOut: 0n, feeRecipient: dev, feeLocked: false, block: LAUNCH, ts: T0, tx: `0x${'0'.repeat(64)}`,
    trades: [], netHype: 0, sqrtPriceX96: null, graduated: false, name: 'X', symbol: 'X', flows: [] } as CoinState;
}
let n = 0;
/** A trade through the router: `tokens` (millions) to or from `wallet`, `blocks` after launch, 1 s per block. */
function trade(c: CoinState, wallet: Address, side: 'buy' | 'sell', eth: number, blocks: number, millions = 10): Hex {
  const tx = keccak256(toHex(`tx${n++}`)), block = LAUNCH + blocks, ts = T0 + blocks, value = BigInt(millions) * 1_000_000n * e18;
  c.trades.push({ ts, block, tx, sender: router, side, hype: eth, tokens: millions * 1e6, priceHype: eth / (millions * 1e6) });
  const pool = manager.toLowerCase(), w = wallet.toLowerCase(), r = router.toLowerCase();
  const hops: [string, string][] = side === 'buy' ? [[pool, r], [r, w]] : [[w, r], [r, pool]];
  for (const [from, to] of hops) c.flows.push({ tx, block, ts, from, to, value });
  return tx;
}
/** One transaction that buys for several wallets (a bundler): the router splits one buy among them. */
function bundleBuy(c: CoinState, wallets: Address[], blocks: number, millions = 10): Hex {
  const tx = keccak256(toHex(`tx${n++}`)), block = LAUNCH + blocks, ts = T0 + blocks, value = BigInt(millions) * 1_000_000n * e18, r = router.toLowerCase();
  c.trades.push({ ts, block, tx, sender: router, side: 'buy', hype: wallets.length, tokens: wallets.length * millions * 1e6, priceHype: 1 / (millions * 1e6) });
  c.flows.push({ tx, block, ts, from: manager.toLowerCase(), to: r, value: value * BigInt(wallets.length) });
  for (const w of wallets) c.flows.push({ tx, block, ts, from: r, to: w.toLowerCase(), value });
  return tx;
}
/** A plain transfer (no swap): it moves balances, never makes a trade. */
function transfer(c: CoinState, from: Address, to: Address, millions: number, blocks: number) {
  const tx = keccak256(toHex(`tx${n++}`));
  c.flows.push({ tx, block: LAUNCH + blocks, ts: T0 + blocks, from: from.toLowerCase(), to: to.toLowerCase(), value: BigInt(millions) * 1_000_000n * e18 });
}
const opts = (over: Partial<TagOptions> = {}): TagOptions => ({ excluded: [protocol], sniperBlocks: 35, bundle: { firstBlocks: 35, fundingWindowH: 24, minWallets: 3 }, nativeUsd: 3000, ...over });
const byWallet = (t: ReturnType<typeof walletTags>) => new Map(t.wallets.map(w => [w.wallet, w]));

/** The pool mints the supply to itself; the protocol address holds a large share and is never a holder. */
function launched() {
  const c = coin();
  c.flows.push({ tx: c.tx, block: LAUNCH, ts: T0, from: zeroAddress, to: manager.toLowerCase(), value: SUPPLY });
  transfer(c, manager, protocol, 400, 0);
  return c;
}

describe('wallet tags', () => {
  it('tags the deployer, launch snipers and top holders from trades and transfers alone', () => {
    const c = launched();
    trade(c, dev, 'buy', 1, 0, 50);
    trade(c, snipe1, 'buy', 0.5, 2, 20); trade(c, snipe2, 'buy', 0.4, 30, 15);
    trade(c, late, 'buy', 0.1, 400, 1);
    trade(c, whale, 'buy', 3, 500, 90);
    trade(c, dev, 'sell', 0.8, 600, 40);
    const t = walletTags(c, opts()), w = byWallet(t);
    expect(w.get(dev)).toMatchObject({ tags: ['dev', 'top10'], why: { dev: 'Deployed this coin' } });
    expect(w.get(snipe1)?.tags).toEqual(['sniper', 'top10']);
    expect(w.get(snipe1)?.why.sniper).toBe('Bought 2 blocks after launch (first 35 blocks)');
    expect(w.get(snipe2)?.tags).toContain('sniper');
    expect(w.get(late)?.tags).toEqual(['top10']); // a small holder, but one of fewer than ten
    expect(w.get(whale)?.why.top10).toBe('Holder #1 · 9% of supply');
    // Pool, protocol and zero addresses are never tagged.
    for (const a of [manager, protocol, zeroAddress, router]) expect(w.has(getAddress(a))).toBe(false);
    // Without funding lookups the funding-based tags are named unavailable, not guessed.
    expect(t.unavailable).toEqual(['fresh', 'funded_bundles']);
    // Every trade by a tagged wallet is a marker, oldest first, sized in USD; the dev's sell carries its tags.
    expect(t.markers.map(m => [m.wallet, m.side])).toEqual([[dev, 'buy'], [snipe1, 'buy'], [snipe2, 'buy'], [late, 'buy'], [whale, 'buy'], [dev, 'sell']]);
    expect(t.markers.at(-1)).toMatchObject({ native: 0.8, usd: 2400, tags: ['dev', 'top10'], block: LAUNCH + 600 });
  });

  it('only counts the ten largest holders', () => {
    const c = launched();
    for (let i = 1; i <= 12; i++) trade(c, A(0x10000 + i), 'buy', 0.1, 100 + i, i);
    const w = byWallet(walletTags(c, opts()));
    expect(w.get(A(0x10000 + 12))?.why.top10).toBe('Holder #1 · 1.2% of supply');
    expect(w.has(A(0x10000 + 1))).toBe(false);
    expect(w.has(A(0x10000 + 2))).toBe(false);
    expect([...w.values()].filter(x => x.tags.includes('top10'))).toHaveLength(10);
  });

  it('tags wallets one transaction bought for as a bundle, and the wallets it passes tokens to; same-block buyers are not one', () => {
    const c = launched();
    trade(c, dev, 'buy', 1, 0); bundleBuy(c, [snipe1, snipe2], 1);
    // Three wallets in one block, each in its own transaction (copy traders, snipers): not a bundle.
    for (const w of [A(0x20001), A(0x20002), A(0x20003)]) trade(c, w, 'buy', 0.1, 2, 1);
    // The bundle sells from one wallet and buys into a fresh one in the same transaction.
    const tx = keccak256(toHex(`tx${n++}`)), r = router.toLowerCase(), v = 5_000_000n * e18;
    c.trades.push({ ts: T0 + 40, block: LAUNCH + 40, tx, sender: router, side: 'sell', hype: 0.5, tokens: 5e6, priceHype: 1e-7 });
    c.trades.push({ ts: T0 + 40, block: LAUNCH + 40, tx, sender: router, side: 'buy', hype: 0.5, tokens: 5e6, priceHype: 1e-7 });
    for (const [from, to] of [[snipe1.toLowerCase(), r], [r, manager.toLowerCase()], [manager.toLowerCase(), r], [r, late.toLowerCase()]] as const) c.flows.push({ tx, block: LAUNCH + 40, ts: T0 + 40, from, to, value: v });
    const w = byWallet(walletTags(c, opts()));
    expect(w.get(snipe1)?.tags).toEqual(['bundle', 'sniper', 'top10']);
    expect(w.get(snipe1)?.why.bundle).toBe('Bought in one transaction with 1 other wallet (a bundle of 3)');
    expect(w.get(late)?.why.bundle).toBe('Received tokens a bundle bought at launch (a bundle of 3)');
    expect(w.get(dev)?.tags).not.toContain('bundle');
    expect(w.get(A(0x20001))?.tags).not.toContain('bundle');
  });

  it('uses traced funders: funded-together bundles, dev-funded wallets and fresh wallets; hubs tie no one', () => {
    const c = launched();
    trade(c, dev, 'buy', 1, 0);
    trade(c, funded, 'buy', 1, 3); trade(c, friend, 'buy', 1, 8); trade(c, snipe1, 'buy', 1, 20);
    trade(c, snipe2, 'buy', 1, 25); trade(c, late, 'buy', 1, 26); trade(c, whale, 'buy', 1, 27);
    const fundedBy: Record<string, { funder: string | null; fundedTs: number | null; hub: boolean }> = {
      [dev.toLowerCase()]: { funder: boss, fundedTs: T0 - 50_000, hub: false },
      [funded.toLowerCase()]: { funder: boss, fundedTs: T0 - 3600, hub: false },
      [friend.toLowerCase()]: { funder: boss, fundedTs: T0 - 7200, hub: false },
      [snipe1.toLowerCase()]: { funder: dev, fundedTs: T0 - 600, hub: false },
      // Paid by a hub (a bridge, an exchange): fresh, but no bundle with the others the hub paid.
      [snipe2.toLowerCase()]: { funder: A(0x4b), fundedTs: T0 - 95, hub: true },
      [late.toLowerCase()]: { funder: A(0x4b), fundedTs: T0 - 60, hub: true },
      [whale.toLowerCase()]: { funder: A(0x4b), fundedTs: T0 - 5 * 86_400, hub: true },
    };
    const funding: FundingLookup = w => fundedBy[w.toLowerCase()];
    const t = walletTags(c, opts({ funding })), w = byWallet(t);
    expect(t.unavailable).toEqual([]);
    // boss funded the deployer, `funded` and `friend`: three early buyers, so the two others are a bundle.
    expect(w.get(funded)?.why.bundle).toBe('Funded by 0x0000…B055 with 2 other early buyers');
    expect(w.get(friend)?.tags).toContain('bundle');
    expect(w.get(dev)?.tags).not.toContain('bundle');
    expect(w.get(snipe1)?.tags[0]).toBe('dev');
    expect(w.get(snipe1)?.why.dev).toBe('First funded by the deployer');
    expect(w.get(funded)?.why.fresh).toBe('First funded 1 h before its first buy');
    expect(w.get(snipe2)?.why.fresh).toBe('First funded 2 min before its first buy');
    expect(w.get(snipe2)?.tags).not.toContain('bundle');
    expect(w.get(late)?.tags).not.toContain('bundle');
    expect(w.get(whale)?.tags).not.toContain('fresh');
  });

  it('caps and windows the markers, newest kept', () => {
    const c = launched();
    for (let i = 0; i < 20; i++) trade(c, dev, i % 2 ? 'sell' : 'buy', 0.1, 100 + i, 1);
    const { markers } = walletTags(c, opts());
    const out = markersBetween(markers, T0 + 105, T0 + 119, 5);
    expect(out.truncated).toBe(true);
    expect(out.markers.map(m => m.ts)).toEqual([115, 116, 117, 118, 119].map(s => T0 + s));
    expect(markersBetween(markers, 0, T0 + 101, 5)).toMatchObject({ truncated: false, markers: [{ ts: T0 + 100 }, { ts: T0 + 101 }] });
  });

  it('leaves USD unknown without a price or for a coin quoted in another token', () => {
    const c = launched(); trade(c, dev, 'buy', 1, 0);
    expect(walletTags(c, opts({ nativeUsd: null })).markers[0]!.usd).toBeNull();
    expect(walletTags(c, opts({ nativeUsd: null })).markers[0]!.native).toBe(1);
    c.quote = A(0xe7);
    expect(walletTags(c, opts()).markers[0]).toMatchObject({ usd: null, native: null });
  });
});

describe('GET /v2/coins/:address/tags', () => {
  function serve(store?: Pick<HistoryStore, 'funder' | 'isHub'>) {
    const c = launched();
    trade(c, dev, 'buy', 1, 0); trade(c, snipe1, 'buy', 1, 1); trade(c, late, 'buy', 1, 300);
    for (let i = 0; i < MAX_MARKERS + 10; i++) trade(c, dev, 'sell', 0.001, 400 + i, 1);
    const edge = { ctx: () => ({ nowSec: T0 + 99_999, head: 12_345, hypeUsd: 3000 }), tracker: { coin: (a: string) => a.toLowerCase() === token.toLowerCase() ? c : undefined },
      chain: { excluded: () => [protocol], profile: { sniperBlocks: 35, name: 'Robinhood Chain', text: { launches: 'launches' },
        playbooks: { bundle_dump: { firstBlocks: 35, fundingWindowH: 24, minWallets: 3 } } } } } as unknown as Edge;
    const app = Fastify();
    feature.register({ app, edge, ...(store ? { store: store as HistoryStore } : {}) });
    return { app, c };
  }

  it('serves tagged wallets and capped markers, and names what it cannot tag', async () => {
    const { app } = serve();
    const r = await app.inject(`/v2/coins/${token.toLowerCase()}/tags`);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ version: 2, coin: token, asOfBlock: 12_345, truncated: true, unavailable: ['fresh', 'funded_bundles'] });
    expect(body.markers).toHaveLength(MAX_MARKERS);
    expect(body.wallets.find((w: { wallet: string }) => w.wallet === dev).tags).toEqual(['dev']); // it sold more than it bought: not a holder
    const windowed = (await app.inject(`/v2/coins/${token}/tags?from=${T0}&to=${T0 + 1}`)).json();
    expect(windowed).toMatchObject({ truncated: false, markers: [{ wallet: dev, side: 'buy', usd: 3000 }, { wallet: snipe1 }] });
    await app.close();
  });

  it('reads traced funders from the store when there is one', async () => {
    const { app } = serve({ funder: (w: string) => w.toLowerCase() === late.toLowerCase() ? { wallet: late, funder: boss, fundedTs: T0 + 200, fundedBlock: 1, tx: null } : undefined, isHub: () => false });
    const body = (await app.inject(`/v2/coins/${token}/tags`)).json();
    expect(body.unavailable).toEqual([]);
    expect(body.wallets.find((w: { wallet: string }) => w.wallet === late).tags).toContain('fresh');
    await app.close();
  });

  it('answers 400 for a bad address and 404 for a coin it does not follow', async () => {
    const { app } = serve();
    expect((await app.inject('/v2/coins/nope/tags')).statusCode).toBe(400);
    const missing = await app.inject(`/v2/coins/${A(0xdead1)}/tags`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('not_found');
    await app.close();
  });

  it('is loaded only while the wallet_tags flag is on', async () => {
    expect((await loadFeatures(new Set())).map(f => f.flag)).not.toContain('wallet_tags');
    expect((await loadFeatures(new Set(['wallet_tags']))).map(f => f.flag)).toContain('wallet_tags');
  });
});
