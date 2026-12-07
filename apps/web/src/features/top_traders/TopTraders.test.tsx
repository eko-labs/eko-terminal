import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { activeCoinSlots } from '../../components/coinSlots';
import { featuresFrom } from '../../features';
import feature from './index';
import { TopTradersView } from './TopTraders';
import { afterLaunch, FIRST_ROWS, followInBrowser, money, pnlSplit, summary, supplyPct, TopTradersSchema, topTradersPath, TRACKED_KEY, UNPRICED_TEXT, type TopTraders } from './model';

const COIN = '0x5d2c41f39a0b77e8c6a1f3d920e4b18a6f7c0e35';
const W = (n: number) => `0x${(0x3f9b6e21d07ac458e9f12b6d0c83a57e4f60d2b0n + BigInt(n)).toString(16)}`;
const FORBIDDEN = /guarantee|win rate|rug-proof|\bsafe\b|audited|will (pump|moon|go up)|mock|demo|fake|fixture|sample|test data|placeholder/i;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const amt = (usd: number) => ({ native: usd / 3000, usd });
const trader = (i: number, profit: number, holds = true) => ({ wallet: W(i), rank: i, roles: i === 1 ? ['dev'] : i === 2 ? ['bundle', 'sniper'] : [],
  profit: amt(profit), realized: amt(profit / 2), unrealized: amt(profit / 2), spent: amt(500), received: amt(300), firstBuySec: i === 1 ? 0 : i * 70, firstBuyTs: 1_800_000_000 + i * 70,
  buys: 2, sells: 1, holds, heldPct: holds ? 1.234 : 0, receivedTokens: false, sentTokens: false });
const reply = (over: Partial<TopTraders> = {}): TopTraders => TopTradersSchema.parse({
  version: 2, coin: COIN, asOfBlock: 9_012_345, native: 'ETH', launchTs: 1_800_000_000, history: { complete: true, since: 1_800_000_000 },
  price: { native: 1e-7, usd: 0.0003 }, nativeUsd: 3000, buyers: 40, transferOnly: 2,
  traders: [trader(1, 4200), trader(2, 3100), trader(3, 900, false), trader(4, 400), trader(5, 120, false), trader(6, 80), trader(7, -40)], ...over });


describe('top traders model', () => {
  it('says the best profit and how many of the top five still hold, in one sentence', () => {
    expect(summary(reply())).toBe('The best wallet made $4.20K; 3 of the top 5 still hold.');
    expect(summary(reply({ traders: [] }))).toBe('No wallet has a profit to rank yet.');
    expect(summary(reply({ traders: [trader(1, -50)] as TopTraders['traders'] }))).toMatch(/^No wallet is up on this coin/);
  });
  it('formats money, times after launch and shares plainly', () => {
    expect(money(amt(4200), 'ETH', true)).toBe('+$4.20K'); expect(money(amt(-40), 'ETH', true)).toBe('-$40.00');
    expect(money({ native: 1.2345, usd: null }, 'ETH')).toBe('1.23 ETH');
    expect([0, 4, 125, 9000, 200_000].map(afterLaunch)).toEqual(['at launch', '4 s after launch', '2 min after launch', '2.5 h after launch', '2.3 d after launch']);
    expect(supplyPct(1.234)).toBe('1.23%'); expect(supplyPct(0.004)).toBe('<0.01%');
    expect(topTradersPath(COIN)).toBe(`/v2/coins/${COIN}/top-traders?limit=20`);
  });
  it('follows in this browser the way the wallet tracker keeps its list, three at most', () => {
    const kept = new Map<string, string>(), store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
    expect(followInBrowser(W(1), store)).toBe('added');
    expect(followInBrowser(W(1).toUpperCase().replace('0X', '0x'), store)).toBe('already');
    expect(followInBrowser(W(2), store)).toBe('added'); expect(followInBrowser(W(3), store)).toBe('added');
    expect(followInBrowser(W(4), store)).toHaveProperty('error');
    expect(JSON.parse(kept.get(TRACKED_KEY)!)).toEqual([W(3), W(2), W(1)].map(wallet => ({ wallet, nickname: '' })));
  });
  it('computes realized vs paper P&L split, share percentage, and trader counts', () => {
    const base = reply();
    const topFive = pnlSplit(base.traders.slice(0, FIRST_ROWS));
    expect(topFive.realized.usd).toBe(4360);
    expect(topFive.unrealized.usd).toBe(4360);
    expect(topFive.cashedSharePct).toBe(50);
    expect(topFive.cashedOutCount).toBe(5);
    expect(topFive.paperOnlyCount).toBe(0);
    expect(pnlSplit(base.traders, FIRST_ROWS)).toEqual(topFive);

    const mixed = TopTradersSchema.parse({
      ...base,
      traders: [
        { ...trader(1, 3000), realized: amt(2400), unrealized: amt(600), sells: 2 },
        { ...trader(2, 1000), realized: amt(0), unrealized: amt(1000), sells: 0 },
        { ...trader(3, -200, false), realized: amt(-200), unrealized: amt(0), sells: 1 },
      ],
    }).traders;
    const m = pnlSplit(mixed);
    expect(m.realized.usd).toBe(2200);
    expect(m.unrealized.usd).toBe(1600);
    expect(m.cashedSharePct).toBe(58);
    expect(m.cashedOutCount).toBe(1);
    expect(m.paperOnlyCount).toBe(1);

    const paperOnly = pnlSplit([
      TopTradersSchema.parse({ ...base, traders: [{ ...trader(1, 1500), realized: amt(0), unrealized: amt(1500), sells: 0 }] }).traders[0]!,
    ]);
    expect(paperOnly.cashedSharePct).toBeNull();
    expect(paperOnly.cashedOutCount).toBe(0);
    expect(paperOnly.paperOnlyCount).toBe(1);

    const nativeOnly = pnlSplit([
      TopTradersSchema.parse({
        ...base,
        nativeUsd: null,
        traders: [{ ...trader(1, 3000), profit: { native: 1, usd: null }, realized: { native: 0.75, usd: null }, unrealized: { native: 0.25, usd: null }, spent: { native: 0.5, usd: null }, received: { native: 1.25, usd: null } }],
      }).traders[0]!,
    ]);
    expect(nativeOnly.realized).toEqual({ native: 0.75, usd: null });
    expect(nativeOnly.unrealized).toEqual({ native: 0.25, usd: null });
    expect(nativeOnly.cashedSharePct).toBe(75);

    expect(pnlSplit([])).toEqual({
      realized: { native: 0, usd: null },
      unrealized: { native: 0, usd: null },
      cashedSharePct: null,
      cashedOutCount: 0,
      paperOnlyCount: 0,
    });
  });
});

describe('top traders on the coin page', () => {
  it('fills a "Who\'s in" section only while its flag is on', () => {
    const features = featuresFrom({ './features/top_traders/index.ts': { default: feature } });
    expect(activeCoinSlots(features, {})).toEqual([]);
    expect(activeCoinSlots(features, { top_traders: true })[0]?.section).toMatchObject({ tab: "Who's in", id: 'top-traders', title: 'Top traders', order: 30 });
    expect(activeCoinSlots(features, { top_traders: true })[0]?.glance).toBeUndefined();
  });
  it('leads with the sentence, shows five rows with roles, and copies addresses while the wallet tracker is off', () => {
    const html = render(<TopTradersView reply={reply()} tracker={false} />), t = text(html);
    expect(t).toContain('The best wallet made $4.20K; 3 of the top 5 still hold.');
    expect(html.match(/class="tt-row"/g)).toHaveLength(5);
    expect(t).toContain('Deployer'); expect(t).toContain('Bundle'); expect(t).toContain('Sniper');
    expect(t).toContain('at launch'); expect(t).toContain('1.23% of supply'); expect(t).toContain('Sold out'); expect(t).toContain('2 / 1');
    expect(t).toContain('Show 7');
    expect(t).toContain('2 wallets only received tokens by transfer');
    expect(html).toContain('>Copy<'); expect(html).not.toContain('>Follow<');
    expect(t).not.toMatch(FORBIDDEN);
  });
  it('offers Follow while the wallet tracker is on', () => {
    const html = render(<TopTradersView reply={reply()} tracker />);
    expect(html).toContain('>Follow<'); expect(html).not.toContain('>Copy<');
  });
  it('says when it counts from later than launch, and when a coin cannot be ranked', () => {
    expect(text(render(<TopTradersView reply={reply({ history: { complete: false, since: 1_800_003_600 } })} tracker={false} />))).toContain('Counted since EKO started following this coin (2027-01-15 09:00 UTC)');
    const off = text(render(<TopTradersView reply={reply({ price: null, unpriced: 'quote_not_converted', traders: [] })} tracker={false} />));
    expect(off).toContain(UNPRICED_TEXT.quote_not_converted); expect(off).not.toContain('best wallet');
  });
  it('shows realized vs paper P&L summary bar and table columns, with dashes for unsell/sold-out rows', () => {
    const custom = reply({
      traders: [
        { ...trader(1, 3000, true), realized: amt(2000), unrealized: amt(1000), sells: 2 },
        { ...trader(2, 1200, false), realized: amt(1200), unrealized: amt(0), sells: 1, heldPct: 0 },
        { ...trader(3, 800, true), realized: amt(0), unrealized: amt(800), sells: 0 },
      ] as TopTraders['traders'],
    });
    const html = render(<TopTradersView reply={custom} tracker={false} />), t = text(html);
    expect(t).toContain('Cashed out (realized)');
    expect(t).toContain('On paper (unrealized)');
    expect(t).toContain('+$3.20K');
    expect(t).toContain('+$1.80K');
    expect(t).toContain('Top 3 · 64% cashed out');
    expect(html).toContain('class="tt-bar"');
    expect(html).toContain('width:64%');
    expect(html).toContain('data-label="Cashed out"');
    expect(html).toContain('data-label="On paper"');
    // Sold-out trader shows — on paper; unselling paper-only trader shows — on cashed out.
    expect(html).toContain('data-label="On paper"><span class="muted">—</span>');
    expect(html).toContain('data-label="Cashed out"><span class="muted">—</span>');
    expect(t).not.toMatch(FORBIDDEN);

    const empty = render(<TopTradersView reply={reply({ traders: [] })} tracker={false} />);
    expect(empty).not.toContain('class="tt-split"');
  });
});
