import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockTransport } from '../../mocks/transport';
import { coinCandles, coinMarkers } from '../../mocks/demo/coin';
import { bucketStart } from '../../components/chart/coinMath';
import { WalletTagsSchema, TAGS, layoutMarkers } from './model';
import { CHAIN_KEY } from '../../lib/chain';

/** The demo coin the update films open: the first Radar row. */
const DEMO = '0xe9082becaa27f99717e78cf80c3dfb1fdbc6f2b1';
const get = (path: string) => createMockTransport()(path, {});

afterEach(() => vi.unstubAllEnvs());

describe('wallet tags in mock mode', () => {
  it('serves believable tags for the demo coin while the flag is on', async () => {
    vi.stubEnv('VITE_FLAGS', 'wallet_tags');
    const r = await get(`/v2/coins/${DEMO}/tags`);
    expect(r.status).toBe(200);
    const t = WalletTagsSchema.parse(await r.json());
    expect(t.unavailable).toEqual([]);
    // Every tag shows, funding-based ones included.
    for (const tag of TAGS) expect(t.wallets.some(w => w.tags.includes(tag))).toBe(true);
    expect(t.wallets.filter(w => w.tags.includes('top10'))).toHaveLength(10);
    expect(t.wallets.some(w => w.why.bundle?.startsWith('Funded by '))).toBe(true);
    expect(t.wallets.some(w => w.why.bundle?.startsWith('Bought in one transaction '))).toBe(true);
    expect(t.wallets.some(w => w.why.dev === 'First funded by the deployer')).toBe(true);
    // Every marker belongs to a tagged wallet and carries its tags.
    const byWallet = new Map(t.wallets.map(w => [w.wallet, w.tags]));
    for (const m of t.markers) expect(m.tags).toEqual(byWallet.get(m.wallet));
    // Spread over the visible candles: launch-block buys first, sells into the later candles.
    const bars = coinCandles(DEMO, '5m'), index = new Map(bars.map((b, i) => [b.ts, i]));
    const at = t.markers.map(m => index.get(bucketStart(m.ts, '5m')));
    expect(at.every(i => i !== undefined)).toBe(true);
    expect(Math.min(...at as number[])).toBe(0);
    expect(new Set(at).size).toBeGreaterThan(25);
    const layout = layoutMarkers(t.markers, m => index.get(bucketStart(m.ts, '5m')) ?? null, { s: 0, e: bars.length }, { dev: true, bundle: true, sniper: true, top10: true, fresh: true });
    expect(layout.placed.length).toBeGreaterThan(30);
    // The Flow and Trades tabs list the coin's demo trades: their latest wallets carry tags too.
    const latest = coinMarkers(DEMO).slice(-32).map(m => m.wallet);
    expect(latest.filter(w => byWallet.has(w)).length).toBeGreaterThanOrEqual(5);
    // Sizes in the chain's native coin too; snipers inside the chain's launch window (35 blocks on Robinhood).
    expect(t.markers.every(m => typeof m.native === 'number' && m.native > 0)).toBe(true);
    const window = CHAIN_KEY === 'robinhood' ? 35 : 10;
    for (const w of t.wallets.filter(x => x.why.sniper)) {
      const [, blocks, of] = /^Bought (\d+) blocks? after launch \(first (\d+) blocks\)$/.exec(w.why.sniper!)!;
      expect(Number(of)).toBe(window); expect(Number(blocks)).toBeLessThanOrEqual(window);
    }
    // Reads like live data on screen: no placeholder words, no patterned addresses.
    const shown = JSON.stringify(t.wallets.map(w => w.why));
    expect(shown).not.toMatch(/mock|demo|example|sample|test|fake/i);
    for (const a of [...t.wallets.map(w => w.wallet), ...t.markers.map(m => m.tx), ...coinMarkers(DEMO).map(m => m.wallet)]) {
      expect(a).toMatch(/^0x[0-9a-f]+$/);
      expect(a).not.toMatch(/(.)\1{5}|^0x(..)\2{3}/);
    }
    expect(JSON.stringify(coinMarkers(DEMO))).not.toMatch(/mock|demo|example|sample|test|fake/i);
    // The same reply every time.
    expect(await (await get(`/v2/coins/${DEMO}/tags`)).json()).toEqual(t);
  });

  it('answers 404 while the flag is off, and for a coin without a demo chart', async () => {
    vi.stubEnv('VITE_FLAGS', '');
    expect((await get(`/v2/coins/${DEMO}/tags`)).status).toBe(404);
    vi.stubEnv('VITE_FLAGS', 'wallet_tags');
    expect((await get(`/v2/coins/0x${'1'.repeat(40)}/tags`)).status).toBe(404);
  });
});
