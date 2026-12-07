import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem';
import type { CoinState } from '../../../src/tracker.js';
import type { Edge } from '../../../src/service.js';
import { loadFeatures } from '../../../src/features/index.js';
import { positions } from '../../../src/positions.js';
import feature, { DEFAULT_LIMIT, MAX_LIMIT } from '../../../src/features/top_traders/index.js';
import { topTraders, type TraderOptions } from '../../../src/features/top_traders/traders.js';
import { fx, nymo } from '../../fixtures/nymo.js';

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const token = A(0x70c), manager = A(0x9a1), launcher = A(0xfac), router = A(0x707), protocol = A(0x9e0);
const dev = A(0xde5), sniper = A(0x5a1), whale = A(0xb16), dipBuyer = A(0xd1b), lateBuyer = A(0x1a7e), gifted = A(0x91f7);
const LAUNCH = 1000, T0 = 1_800_000_000, M = 1_000_000n * 10n ** 18n, SUPPLY = 1000n * M;

function coin(): CoinState {
  const c = { launchpad: 'pons', key: null, flipped: false, supplyFromMints: false, launcher, manager, token, creator: dev, poolId: `0x${'0'.repeat(64)}`, quote: zeroAddress,
    supply: SUPPLY, configId: 0n, firstBuyIn: 0n, firstBuyOut: 0n, feeRecipient: dev, feeLocked: false, block: LAUNCH, ts: T0, tx: `0x${'1'.repeat(64)}`,
    trades: [], netHype: 0, sqrtPriceX96: null, graduated: false, name: 'X', symbol: 'X', flows: [] } as CoinState;
  c.flows.push({ tx: c.tx, block: LAUNCH, ts: T0, from: zeroAddress, to: manager.toLowerCase(), value: SUPPLY });
  return c;
}
let n = 0;
function trade(c: CoinState, wallet: Address, side: 'buy' | 'sell', eth: number, sec: number, millions: number): Hex {
  const tx = keccak256(toHex(`tt${n++}`)), ts = T0 + sec, block = LAUNCH + sec, value = BigInt(millions) * M;
  c.trades.push({ ts, block, tx, sender: router, side, hype: eth, tokens: millions * 1e6, priceHype: eth / (millions * 1e6) });
  const pool = manager.toLowerCase(), w = wallet.toLowerCase(), r = router.toLowerCase();
  for (const [from, to] of side === 'buy' ? [[pool, r], [r, w]] : [[w, r], [r, pool]]) c.flows.push({ tx, block, ts, from: from!, to: to!, value });
  return tx;
}
function transfer(c: CoinState, from: Address, to: Address, millions: number, sec: number) {
  c.flows.push({ tx: keccak256(toHex(`tt${n++}`)), block: LAUNCH + sec, ts: T0 + sec, from: from.toLowerCase(), to: to.toLowerCase(), value: BigInt(millions) * M });
}
/** A launch: the deployer and a sniper buy cheap, a whale buys high and holds, one wallet buys the dip and sells, a gift. */
function launched() {
  const c = coin();
  trade(c, dev, 'buy', 1, 0, 100);          // 0.01 per million
  trade(c, sniper, 'buy', 0.5, 2, 40);      // 0.0125
  trade(c, whale, 'buy', 6, 600, 60);       // 0.1
  trade(c, sniper, 'sell', 3, 900, 30);     // 0.1
  trade(c, dipBuyer, 'buy', 1, 1200, 20);   // 0.05
  trade(c, dipBuyer, 'sell', 2.4, 1800, 20); // 0.12
  transfer(c, dev, gifted, 10, 1900);
  trade(c, lateBuyer, 'buy', 0.8, 2400, 10); // 0.08: the price now
  return c;
}
const opts = (over: Partial<TraderOptions> = {}): TraderOptions => ({ excluded: [protocol], sniperBlocks: 35, bundle: { firstBlocks: 35, minWallets: 3 }, nativeUsd: 3000, limit: 20, ...over });

describe('top traders', () => {
  it('ranks the wallets that bought by profit now: realized plus what they still hold, less its cost', () => {
    const c = launched(), book = positions(c, { excluded: [protocol] });
    const t = topTraders(c, book, opts());
    expect(t.traders.map(x => x.wallet)).toEqual([dev, sniper, dipBuyer, lateBuyer, whale]);
    const [d, s, dip, , w] = t.traders;
    // The deployer: 90M left of 100M bought for 1 ETH (10M sent away with its cost), worth 0.08 each now.
    expect(d).toMatchObject({ rank: 1, roles: ['dev'], buys: 1, sells: 0, holds: true, heldPct: 9, firstBuySec: 0, sentTokens: true, receivedTokens: false });
    expect(d!.profit.native).toBeCloseTo(90 * 0.08 - 0.9, 6);
    expect(d!.profit.usd).toBeCloseTo((90 * 0.08 - 0.9) * 3000, 1);
    expect(d!.spent).toEqual({ native: 1, usd: 3000 });
    // The sniper sold 30M of 40M for 3 ETH: realized 3 - 0.375, and 10M still held.
    expect(s).toMatchObject({ roles: ['sniper'], buys: 1, sells: 1, firstBuySec: 2, holds: true, heldPct: 1 });
    expect(s!.realized.native).toBeCloseTo(2.625, 6);
    expect(s!.unrealized.native).toBeCloseTo(10 * 0.08 - 0.125, 6);
    expect(dip).toMatchObject({ holds: false, heldPct: 0, buys: 1, sells: 1 });
    expect(dip!.profit.native).toBeCloseTo(1.4, 6);
    // Bought high, still down.
    expect(w!.profit.native).toBeCloseTo(60 * 0.08 - 6, 6);
    // A wallet that only received tokens is not ranked (its cost is unknown), only counted.
    expect(t.traders.map(x => x.wallet)).not.toContain(gifted);
    expect(t).toMatchObject({ buyers: 5, transferOnly: 1 });
  });

  it('marks launch bundles, and keeps USD empty without a native price', () => {
    const c = launched();
    // One transaction buys for three wallets in the launch window.
    const tx = keccak256(toHex('bundle')), wallets = [A(0xb1), A(0xb2), A(0xb3)];
    c.trades.push({ ts: T0 + 1, block: LAUNCH + 1, tx, sender: router, side: 'buy', hype: 0.3, tokens: 30e6, priceHype: 1e-8 });
    c.flows.push({ tx, block: LAUNCH + 1, ts: T0 + 1, from: manager.toLowerCase(), to: router.toLowerCase(), value: 30n * M });
    for (const w of wallets) c.flows.push({ tx, block: LAUNCH + 1, ts: T0 + 1, from: router.toLowerCase(), to: w.toLowerCase(), value: 10n * M });
    const t = topTraders(c, positions(c, { excluded: [protocol] }), opts({ nativeUsd: null, limit: 50 }));
    for (const w of wallets) expect(t.traders.find(x => x.wallet === w)?.roles).toEqual(['bundle', 'sniper']);
    expect(t.traders[0]!.profit.usd).toBeNull();
  });

  it('ranks no one when the coin cannot be priced', () => {
    const c = { ...launched(), quote: A(0x7770) } as CoinState;
    expect(topTraders(c, positions(c, { excluded: [protocol] }), opts())).toEqual({ traders: [], buyers: 0, transferOnly: 6 });
  });

  it('names the deployer and the launch bundle at a real launch (NYMO)', () => {
    const c = nymo();
    c.trades.forEach((t, i) => { t.hype = 0.01 * (1 + (i % 5)); t.priceHype = 1e-9; });
    const excluded = [fx.curve, fx.factory, fx.manager, '0xe33E9E479dF8802cb0866d5d05258bEc4cF62948', '0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044'].map(a => getAddress(a));
    const t = topTraders(c, positions(c, { excluded }), opts({ excluded, limit: 50 }));
    expect(t.traders).toHaveLength(50);
    const roleOf = (w: string) => t.traders.find(x => x.wallet.toLowerCase() === w)?.roles;
    expect(roleOf('0x1fd3598b55ae38564d6c0c4cdfcb11d3a293cbac')).toContain('bundle');
    expect(t.traders.every((x, i) => i === 0 || t.traders[i - 1]!.profit.native >= x.profit.native)).toBe(true);
    const all = topTraders(c, positions(c, { excluded }), opts({ excluded, limit: 500 }));
    expect(all.traders.find(x => x.wallet.toLowerCase() === fx.deployer)?.roles).toEqual(['dev']);
  });
});

describe('GET /v2/coins/:address/top-traders', () => {
  function serve(hypeUsd: number | null = 3000) {
    const c = launched();
    const edge = { ctx: () => ({ nowSec: T0 + 9999, head: 12_345, hypeUsd }), tracker: { coin: (a: string) => a.toLowerCase() === token.toLowerCase() ? c : undefined },
      chain: { excluded: () => [protocol], profile: { native: 'ETH', sniperBlocks: 35, name: 'Robinhood Chain', text: { launches: 'launches' },
        playbooks: { bundle_dump: { firstBlocks: 35, fundingWindowH: 24, minWallets: 3 } } } } } as unknown as Edge;
    const app = Fastify();
    feature.register({ app, edge });
    return { app, c };
  }

  it('serves the ranking with the price, the history it rests on and who is not ranked', async () => {
    const { app } = serve();
    const r = await app.inject(`/v2/coins/${token.toLowerCase()}/top-traders`);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ version: 2, coin: token, asOfBlock: 12_345, native: 'ETH', launchTs: T0, history: { complete: true, since: T0 },
      price: { native: 0.00000008, usd: 0.00024 }, nativeUsd: 3000, buyers: 5, transferOnly: 1 });
    expect(body.unpriced).toBeUndefined();
    expect(body.traders[0]).toMatchObject({ wallet: dev, rank: 1, roles: ['dev'] });
    expect((await app.inject(`/v2/coins/${token}/top-traders?limit=2`)).json().traders).toHaveLength(2);
    await app.close();
  });

  it('answers 400 for a bad address or limit and 404 for a coin it does not follow', async () => {
    const { app } = serve();
    expect((await app.inject('/v2/coins/nope/top-traders')).statusCode).toBe(400);
    for (const bad of ['0', String(MAX_LIMIT + 1), '2.5', 'x']) expect((await app.inject(`/v2/coins/${token}/top-traders?limit=${bad}`)).statusCode).toBe(400);
    const missing = await app.inject(`/v2/coins/${A(0xdead1)}/top-traders`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('not_found');
    expect(DEFAULT_LIMIT).toBe(20);
    await app.close();
  });

  it('says why a coin has no ranking instead of guessing', async () => {
    const { app, c } = serve();
    c.quote = A(0x7770);
    const body = (await app.inject(`/v2/coins/${token}/top-traders`)).json();
    expect(body).toMatchObject({ price: null, unpriced: 'quote_not_converted', traders: [] });
    await app.close();
  });

  it('is loaded only while the top_traders flag is on', async () => {
    expect((await loadFeatures(new Set())).map(f => f.flag)).not.toContain('top_traders');
    expect((await loadFeatures(new Set(['top_traders']))).map(f => f.flag)).toContain('top_traders');
  });
});
