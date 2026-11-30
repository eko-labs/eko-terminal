import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Alert } from '@eko/shared';
import { useWatch } from '../../store/watch';
import { enabledRoutes, resolveRoute, withFeatures, BASE_ROUTES } from '../../routes';
import { activeCoinSlots } from '../../components/coinSlots';
import { AlertList } from '../../components/shell/AlertsDrawer';
import { featuresFrom } from '../../features';
import feature from './index';
import DevSells, { RulesList, SellAlerts, SourceToggles } from './DevSells';
import { SellsPanel } from './CoinSells';
import { amount, CoinSellsSchema, DEFAULT_RULES, mergeAlerts, pct, rulesText, type CoinSells } from './model';

// Server rendering uses Zustand's original snapshot; select the seeded client state (as Watch.test does).
vi.mock('../../store/watch', async importOriginal => {
  const actual = await importOriginal<typeof import('../../store/watch')>();
  return { ...actual, useWatch: Object.assign((select: (state: ReturnType<typeof actual.useWatch.getState>) => unknown) => select(actual.useWatch.getState()), actual.useWatch) };
});
afterEach(() => useWatch.getState().setOwner(null));

const COIN = '0x7b3e91c0d24af58e16b9a7c3f0d5e82b4a619c07', DEV = '0x4c9a17e2b85d03f6a1e7c94b2d08f53a6e1b7c92', SNIPER = '0x91d4e7a03c6b58f2e0a9d17c4b83f65e2a0d9c13';
const NOW = 1_800_000_000;
const FORBIDDEN = /smart money|guarantee|win rate|rug-proof|\bsafe\b|audited|will (pump|moon|go up|dump)/i;
const alert = (over: Partial<Alert> = {}): Alert => ({ id: 'dev_sell:a', ts: new Date((NOW - 120) * 1000).toISOString(), kind: 'dev_sell', level: 'danger', coin: COIN as Alert['coin'],
  symbol: { text: 'WREN', flags: [], truncated: false }, title: 'Dev sold 42% of their $WREN (1.8 ETH)',
  body: 'That is 8.4% of supply. They still hold 12% of supply. You watch this coin. Check the coin before you trade.', url: `/coin/${COIN}`, read: false, ...over });
const sells = (rows: CoinSells['rows'], over: Partial<CoinSells> = {}): CoinSells => CoinSellsSchema.parse({ version: 2, coin: COIN, asOfBlock: 1, native: 'ETH', minShare: 0.001, rows,
  dev: { wallet: DEV, soldShare: 0.084, sells: 1 }, insiders: { dev: 1, sniper: 2 }, unavailable: [], ...over });
const row = (over: Partial<CoinSells['rows'][number]> = {}): CoinSells['rows'][number] => ({ wallet: DEV, roles: ['dev'], soldShare: 0.084, ofPosition: 0.42, heldShare: 0.116, native: 1.8, usd: 5670,
  ts: NOW - 120, tx: '0x5be0c7a2', ...over });

describe('dev sell model', () => {
  it('formats shares and sizes as the alerts do', () => {
    expect(pct(0.42)).toBe('42%'); expect(pct(0.061)).toBe('6.1%'); expect(pct(0.06)).toBe('6%'); expect(pct(1)).toBe('100%');
    expect(amount(1.83)).toBe('1.8'); expect(amount(0.412)).toBe('0.41'); expect(amount(152.4)).toBe('152');
  });
  it('states the thresholds from the edge’s figures', () => {
    const text = rulesText(DEFAULT_RULES).join(' ');
    expect(text).toContain('at least 1% of supply'); expect(text).toContain('at least 10% of what the sellers held');
    expect(text).toContain('Danger from 5% of supply'); expect(text).toContain('50% or more'); expect(text).toContain('every 10 minutes'); expect(text).toContain('at most 20 an hour');
    expect(text).not.toMatch(FORBIDDEN);
  });
  it('merges the edge’s list with alerts that arrived since, newest first, without repeats or other kinds', () => {
    const older = alert({ id: 'a', ts: '2027-01-01T00:00:00.000Z' }), newer = alert({ id: 'b', ts: '2027-01-01T00:05:00.000Z' });
    const other = alert({ id: 'c', kind: 'wallet_trade' });
    expect(mergeAlerts([older], [newer, older, other]).map(a => a.id)).toEqual(['b', 'a']);
  });
});

describe('dev sells page', () => {
  it('lists recent alerts with their level, coin and a link to check it, all text inert', () => {
    const html = render(<SellAlerts alerts={[alert(), alert({ id: 'b', level: 'monitor', title: '<img src=x onerror=alert(1)>' })]} nowSec={NOW} />);
    expect(html).toContain('Dev sold 42% of their $WREN (1.8 ETH)'); expect(html).toContain('Danger'); expect(html).toContain('Monitor');
    expect(html).toContain('2m ago'); expect(html).toContain(`href="/coin/${COIN}"`); expect(html).not.toMatch(/<img/);
    expect(render(<SellAlerts alerts={[]} nowSec={NOW} />)).toContain('No dev or insider sells on your coins yet');
  });
  it('offers both sources as switches', () => {
    const html = render(<SourceToggles settings={{ watched: true, bags: false }} busy={false} onChange={() => {}} />);
    expect(html).toContain('Coins I watch'); expect(html).toContain('Coins my wallet holds');
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(render(<RulesList rules={DEFAULT_RULES} />).match(/<li>/g)).toHaveLength(3);
  });
  it('asks signed-out visitors to connect, and keeps the copy within the claims rules', () => {
    const guest = render(<DevSells />);
    expect(guest).toContain('Dev sells'); expect(guest).toContain('Connect wallet'); expect(guest).toContain('When it alerts');
    expect(guest).not.toMatch(FORBIDDEN);
    useWatch.getState().setOwner('demo-account');
    const signed = render(<DevSells />);
    expect(signed).not.toContain('Connect wallet'); expect(signed).toContain('Recent alerts'); expect(signed).toContain('Open alerts');
    expect(signed).not.toMatch(FORBIDDEN);
  });
  it('reads well in the alerts drawer', () => {
    const html = render(<AlertList alerts={[alert()]} />);
    expect(html).toContain('Dev sold 42% of their $WREN (1.8 ETH)'); expect(html).toContain('That is 8.4% of supply'); expect(html).toContain('Open coin');
  });
});

describe('the coin page’s dev and insider sells', () => {
  it('lists each sell with its role, wallet, share of supply and of its bag, size and age', () => {
    const html = render(<SellsPanel data={sells([row({ wallet: SNIPER, roles: ['sniper'], soldShare: 0.034, ofPosition: 1, ts: NOW - 30 }), row()])} nowSec={NOW} />);
    expect(html).toContain('Dev and insider sells'); expect(html).toContain('2 sells · latest 30s ago');
    expect(html).toContain('Sniper'); expect(html).toContain('Dev'); expect(html).toContain('0x91d4…9c13');
    expect(html).toContain('<b>3.4%</b> of supply'); expect(html).toContain('all it held'); expect(html).toContain('42% of its bag');
    expect(html).toContain('1.8 ETH ($5.67K)'); expect(html).toContain('The dev sold 8.4% of supply in 1 sell.');
    expect(html).toContain('href="/dev-sells"');
  });
  it('says when there is nothing to show, and when funding is not traced', () => {
    const html = render(<SellsPanel data={sells([], { dev: { wallet: DEV, soldShare: 0, sells: 0 }, unavailable: ['funding'] })} nowSec={NOW} />);
    expect(html).toContain('none yet'); expect(html).toContain('No sells of 0.1% of supply or more'); expect(html).toContain('The dev has not sold.');
    expect(html).toContain('not traced here'); expect(html).not.toMatch(FORBIDDEN);
  });
});

describe('the dev_sell_alerts flag', () => {
  it('adds its page, menu entry and coin slot only while the flag is on', () => {
    expect(feature.routes?.map(r => r.path)).toEqual(['/dev-sells']);
    expect(feature.nav?.map(n => n.to)).toEqual(['/dev-sells']);
    const routes = withFeatures(BASE_ROUTES, featuresFrom({ './features/dev_sell_alerts/index.ts': { default: feature } }));
    expect(routes.find(r => r.path === '/dev-sells')?.flag).toBe('dev_sell_alerts');
    expect(enabledRoutes({}).some(r => r.path === '/dev-sells')).toBe(false);
    expect(enabledRoutes({ dev_sell_alerts: true }).some(r => r.path === '/dev-sells')).toBe(true);
    expect(resolveRoute('/dev-sells')).toBeNull();
    const found = featuresFrom({ './features/dev_sell_alerts/index.ts': { default: feature } });
    expect(activeCoinSlots(found, {})).toEqual([]);
    expect(activeCoinSlots(found, { dev_sell_alerts: true })[0]?.glance?.order).toBe(30);
    expect(activeCoinSlots(found, { dev_sell_alerts: true })[0]?.section?.tab).toBe("Who's in");
  });
});
