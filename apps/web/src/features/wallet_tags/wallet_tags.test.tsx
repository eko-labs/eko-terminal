import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bar } from '@eko/shared';
import { FEATURES } from '../../features';
import { activeCoinSlots } from '../../components/coinSlots';
import { layoutMarkers, loadTags, MAX_PER_VIEW, useTagStore, WalletTagsSchema, type TagMarker, type WalletTag, type WalletTags } from './model';
import { markerPoint, paintTags, TagBadges, TagKeyView, tagCounts, tradeSize, type TagCore } from './slots';
import { CHAIN_KEY } from '../../lib/chain';
import { walletIndex } from './model';

const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const coin = W(0x70c), dev = W(0xde5), sniper = W(0x5a1), holder = W(0xb16);
const ALL: Record<WalletTag, boolean> = { dev: true, bundle: true, sniper: true, top10: true, fresh: true };
let n = 0;
const marker = (bar: number, side: 'buy' | 'sell', tags: WalletTag[], usd: number | null = 100, wallet = dev): TagMarker =>
  ({ ts: 1000 + bar * 60, block: bar, tx: `0x${(n++).toString(16).padStart(64, '0')}`, wallet, side, usd, tags });
/** A marker's candle: one per minute from ts 1000. */
const indexOf = (m: TagMarker) => (m.ts - 1000) / 60;

/** What the edge answers (apps/edge/src/features/wallet_tags). */
const sample: WalletTags = {
  version: 2, coin, asOfBlock: 12_345, truncated: false, unavailable: [],
  wallets: [{ wallet: dev, tags: ['dev', 'top10'], why: { dev: 'Deployed this coin', top10: 'Holder #2 · 5% of supply' } },
    { wallet: sniper, tags: ['bundle', 'sniper'], why: { bundle: 'Bought in one transaction with 2 other wallets (a bundle of 3)', sniper: 'Bought in the launch block (first 35 blocks)' } },
    { wallet: holder, tags: ['top10'], why: { top10: 'Holder #1 · 9% of supply' } }],
  markers: [marker(0, 'buy', ['dev', 'top10'], 3000), marker(0, 'buy', ['bundle', 'sniper'], 500, sniper), marker(4, 'sell', ['dev', 'top10'], 1200)],
};

afterEach(() => { vi.restoreAllMocks(); useTagStore.setState({ byCoin: {}, shown: ALL }); });

describe('wallet tags model', () => {
  it('reads the edge reply and refuses anything else', () => {
    expect(WalletTagsSchema.parse(sample)).toEqual(sample);
    expect(WalletTagsSchema.safeParse({ ...sample, wallets: [{ wallet: dev, tags: ['human'], why: {} }] }).success).toBe(false);
    expect(WalletTagsSchema.safeParse({ ...sample, markers: [{ ...sample.markers[0], tags: [] }] }).success).toBe(false);
  });

  it('draws only switched-on tags in view, a marker showing its first switched-on tag', () => {
    const ms = [marker(1, 'buy', ['dev', 'top10']), marker(2, 'buy', ['sniper']), marker(30, 'buy', ['dev'])];
    const all = layoutMarkers(ms, indexOf, { s: 0, e: 10 }, ALL);
    expect(all.placed.map(p => [p.index, p.tag])).toEqual([[1, 'dev'], [2, 'sniper']]);
    const noDev = layoutMarkers(ms, indexOf, { s: 0, e: 10 }, { ...ALL, dev: false });
    expect(noDev.placed.map(p => [p.index, p.tag])).toEqual([[1, 'top10'], [2, 'sniper']]);
    expect(layoutMarkers(ms, indexOf, { s: 0, e: 10 }, { ...ALL, sniper: false, dev: false, top10: false }).placed).toEqual([]);
    // A marker with no candle (not loaded) is skipped.
    expect(layoutMarkers(ms, () => null, { s: 0, e: 100 }, ALL).placed).toEqual([]);
  });

  it('stacks three per candle side, most telling tag then largest first, and counts the rest', () => {
    const ms = [marker(3, 'buy', ['fresh'], 9000), marker(3, 'buy', ['top10'], 10), marker(3, 'buy', ['dev'], 1), marker(3, 'buy', ['top10'], 500), marker(3, 'buy', ['sniper'], 50), marker(3, 'sell', ['dev'])];
    const l = layoutMarkers(ms, indexOf, { s: 0, e: 10 }, ALL);
    expect(l.placed.filter(p => p.side === 'buy').map(p => [p.tag, p.stack, p.marker.usd])).toEqual([['dev', 0, 1], ['sniper', 1, 50], ['top10', 2, 500]]);
    expect(l.placed.filter(p => p.side === 'sell')).toHaveLength(1);
    expect(l.more).toEqual([{ index: 3, side: 'buy', n: 2 }]);
    expect(l.hidden).toBe(2);
  });

  it('caps the markers per view, keeping the most telling', () => {
    const ms = Array.from({ length: 400 }, (_, i) => marker(i, i % 2 ? 'sell' : 'buy', [i % 10 === 0 ? 'dev' : 'fresh']));
    const l = layoutMarkers(ms, indexOf, { s: 0, e: 400 }, ALL);
    expect(l.placed).toHaveLength(MAX_PER_VIEW);
    expect(l.hidden).toBe(400 - MAX_PER_VIEW);
    expect(l.placed.filter(p => p.tag === 'dev')).toHaveLength(40);
    expect(new Set(l.placed.map(p => `${p.index}:${p.side}:${p.stack}`)).size).toBe(MAX_PER_VIEW);
  });
});

describe('wallet tags on the chart', () => {
  const bars: Bar[] = Array.from({ length: 10 }, (_, i) => ({ ts: 1000 + i * 60, o: 1, h: 2, l: 1, c: 1.5, vUsd: 10 } as Bar));
  const core: TagCore = { data: bars, L: 12, T: 18, paneWidth: () => 600, mainPaneHeight: () => 400, xForIndex: (i: number) => 12 + i * 60 + 30, yForPrice: (p: number) => 400 - p * 100 };
  function fakeContext() {
    const calls: { fn: string; args: unknown[]; fill?: unknown }[] = [];
    const c = new Proxy({} as Record<string, unknown>, { get: (t, k: string) => k in t ? t[k] : (...args: unknown[]) => { calls.push({ fn: k, args, fill: t.fillStyle }); }, set: (t, k: string, v) => { t[k] = v; return true; } });
    return { c: c as unknown as CanvasRenderingContext2D, calls };
  }

  it('sizes a trade in the native coin with USD beside it', () => {
    const coin = CHAIN_KEY === 'robinhood' ? 'ETH' : 'HYPE';
    expect(tradeSize({ native: 0.41, usd: 1290 })).toBe(`0.41 ${coin} ($1.29K)`);
    expect(tradeSize({ native: 2.5, usd: null })).toBe(`2.50 ${coin}`);
    expect(tradeSize({ usd: 40 })).toBe('$40.00');
    expect(tradeSize({ native: null, usd: null })).toBe('');
  });

  it('puts buys under the candle and sells over it, stacking away from it', () => {
    expect(markerPoint(core, 2, 'buy', 0)).toEqual({ x: 162, y: 309 });
    expect(markerPoint(core, 2, 'buy', 1)).toEqual({ x: 162, y: 320 });
    expect(markerPoint(core, 2, 'sell', 0)).toEqual({ x: 162, y: 191 });
    expect(markerPoint(core, 99, 'sell', 0)).toBeNull();
  });

  it('paints one disc and letter per placed marker, "+n" past a stack, and says when the view is capped', () => {
    const ms = [...Array.from({ length: 5 }, () => marker(1, 'buy', ['sniper'])), marker(4, 'sell', ['dev'])];
    const { c, calls } = fakeContext();
    paintTags(c, core, layoutMarkers(ms, indexOf, { s: 0, e: 10 }, ALL));
    expect(calls.filter(x => x.fn === 'arc')).toHaveLength(4);
    const texts = calls.filter(x => x.fn === 'fillText').map(x => x.args[0]);
    expect(texts.filter(t => t === 'S')).toHaveLength(3);
    expect(texts).toContain('D');
    expect(texts).toContain('+2');
    expect(texts).toContain('4 of 6 tagged trades shown here · zoom in for the rest');
    // Clipped to the price pane, so a marker never draws over the scale.
    expect(calls.find(x => x.fn === 'rect')?.args).toEqual([12, 18, 600, 382]);
  });

  it('shows the key with one toggle per tag and its wallet count, and toggles a tag', () => {
    const toggled: WalletTag[] = [];
    const html = renderToStaticMarkup(<TagKeyView data={sample} shown={ALL} onToggle={t => toggled.push(t)} />);
    for (const word of ['Dev', 'Bundles', 'Snipers', 'Top 10', 'Fresh']) expect(html).toContain(word);
    expect(html.match(/type="checkbox"/g)).toHaveLength(5);
    expect(html.match(/checked=""/g)).toHaveLength(5);
    expect(tagCounts(sample)).toEqual({ dev: 1, bundle: 1, sniper: 1, top10: 2, fresh: 0 });
    expect(html).toContain('Top 10<span class="muted num">2</span>');
    // The store's toggle flips one tag (and the key reads it back).
    useTagStore.getState().toggle('top10');
    expect(useTagStore.getState().shown).toEqual({ ...ALL, top10: false });
    expect(renderToStaticMarkup(<TagKeyView data={sample} shown={useTagStore.getState().shown} onToggle={() => {}} />).match(/checked=""/g)).toHaveLength(4);
    // Before the tags load: toggles, no counts.
    expect(renderToStaticMarkup(<TagKeyView data={null} shown={ALL} onToggle={() => {}} />)).not.toContain('muted num');
    // Never a claim about who a wallet is.
    expect(html).not.toMatch(/agent|human|crew/i);
  });

  it('names what the server cannot tag', () => {
    expect(renderToStaticMarkup(<TagKeyView data={{ ...sample, unavailable: ['fresh', 'funded_bundles'] }} shown={ALL} onToggle={() => {}} />)).toContain('Fresh wallets and funded bundles need funding history');
  });

  it('badges a tagged wallet with its reasons and leaves others alone', () => {
    const index = walletIndex(sample);
    const html = renderToStaticMarkup(<TagBadges tagged={index.get(sniper.toLowerCase())} />);
    expect(html).toContain('>Bundle</span>');
    expect(html).toContain('>Sniper</span>');
    expect(html).toContain('title="Bought in one transaction with 2 other wallets (a bundle of 3)"');
    expect(renderToStaticMarkup(<TagBadges tagged={index.get(W(0x999))} />)).toBe('');
  });

  it('loads a coin once per refresh and keeps the last tags when a read fails', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(sample), { status: 200, headers: { 'content-type': 'application/json' } }));
    await loadTags(coin);
    await loadTags(coin);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).toContain(`/v2/coins/${coin}/tags`);
    expect(useTagStore.getState().byCoin[coin]?.data?.wallets).toHaveLength(3);
    fetch.mockResolvedValue(new Response('{"error":"internal"}', { status: 500 }));
    await loadTags(coin, true);
    expect(useTagStore.getState().byCoin[coin]).toMatchObject({ failed: true, data: { asOfBlock: 12_345 } });
  });
});

describe('the wallet_tags feature folder', () => {
  it('fills the coin page only while its flag is on', () => {
    const found = FEATURES.find(f => f.flag === 'wallet_tags');
    expect(found?.coin?.chartOverlay && found.coin.chartKey && found.coin.wallet).toBeTruthy();
    expect(found?.routes ?? []).toEqual([]);
    expect(activeCoinSlots(FEATURES, {})).toEqual([]);
    expect(activeCoinSlots(FEATURES, { wallet_tags: false })).toEqual([]);
    expect(activeCoinSlots(FEATURES, { wallet_tags: true })).toEqual([found!.coin]);
  });
});
