import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { featuresFrom } from '../../features';
import { enabledRoutes, withFeatures, ROUTES } from '../../routes';
import feature from './index';
import { LinkedDevsView } from './LinkedDevs';
import { LinkedDevsPanelView, PANEL_COINS, PANEL_DEVS } from './Panel';
import { LinkedDevsSchema, notes, topLine, type LinkedDevs } from './model';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const u = (text: string) => ({ text, truncated: false, flags: [] });
const DEV = A(0xd0), FUNDER = A(0xf0);
const coin = (n: number, symbol: string, outcome: string | null, horizon: string | null = outcome ? '24h' : null) => ({ token: A(n), name: u(`${symbol} coin`), symbol: u(symbol),
  launchpad: 'pons', launchedAt: '2026-11-15T10:00:00.000Z', firstVerdict: 'clear', verdict: outcome ? 'danger' : 'monitor', outcome, outcomeHorizon: horizon });
const zero = { rugged: 0, honeypot: 0, dumped: 0, survived: 0, none: 0 };
/** The shape the edge answers (apps/edge/test/features/linked_devs). */
const sample = (over: Partial<Record<keyof LinkedDevs, unknown>> = {}): LinkedDevs => LinkedDevsSchema.parse({
  dev: DEV, coin: A(0xc0), available: true, funding: { status: 'traced', funder: FUNDER, fundedAt: '2026-11-01T00:00:00.000Z', queued: false }, devIsHub: false, devLaunches: 2,
  linked: [
    { address: FUNDER, ties: ['funded_this_dev'], launches: 6, outcomes: { ...zero, rugged: 3, dumped: 2, none: 1 },
      coins: [coin(1, 'LIVE', null), coin(2, 'RUGA', 'rugged'), coin(3, 'DUMPA', 'dumped', '1h'), coin(4, 'RUGB', 'rugged'), coin(5, 'RUGC', 'rugged'), coin(6, 'DUMPB', 'dumped')], truncated: false },
    { address: A(0xd1), ties: ['same_funder'], launches: 2, outcomes: { ...zero, honeypot: 1, survived: 1 }, coins: [coin(7, 'HONEY', 'honeypot'), coin(8, 'CALM', 'survived')], truncated: false },
  ],
  truncated: false, summary: { devs: 2, coins: 8, rugged: 3, honeypot: 1, dumped: 2, survived: 1, none: 1 },
  coverage: { since: '2026-10-01T00:00:00.000Z', checkedAt: '2026-11-20T00:00:00.000Z' }, ...over });
const empty = (funding: Partial<LinkedDevs['funding']>, over: Partial<Record<keyof LinkedDevs, unknown>> = {}) => sample({ linked: [], summary: { devs: 0, coins: 0, ...zero },
  funding: { status: 'traced', funder: FUNDER, fundedAt: null, queued: false, ...funding }, ...over });

describe('linked devs', () => {
  it('leads with the top line', () => {
    expect(topLine(sample().summary)).toBe('2 linked devs · 8 coins · 5 rugged or dumped · 1 honeypot');
    expect(topLine({ ...sample().summary, devs: 1, coins: 1, rugged: 0, dumped: 0, honeypot: 0 })).toBe('1 linked dev · 1 coin · 0 rugged or dumped');
  });

  it("puts a compact panel under the coin's chart: linked devs, their coins with outcome chips, and a full view", () => {
    const html = render(<LinkedDevsPanelView data={sample()} />);
    expect(html).toContain('Linked devs');
    expect(html).toContain('2 linked devs · 8 coins · 5 rugged or dumped · 1 honeypot');
    for (const text of ['Funded this dev', 'Same funder', `href="/linked/${DEV}"`, `href="/linked/${FUNDER}"`, `href="/coin/${A(2)}"`, 'Rugged', 'Dumped', 'Honeypot', 'Survived 24 h', 'No outcome yet']) expect(html).toContain(text);
    // At most PANEL_COINS coins per dev, then a count of the rest.
    expect(html).not.toContain('RUGC');
    expect(html).toContain(`+${6 - PANEL_COINS} more`);
    // A 1-hour measure says so.
    expect(html).toContain('Measured at 1 hour');
    const many = sample({ linked: Array.from({ length: PANEL_DEVS + 2 }, (_, i) => ({ ...sample().linked[1], address: A(0x100 + i) })) });
    expect(render(<LinkedDevsPanelView data={many} />)).toContain('2 more linked devs');
  });

  it('says plainly when the funder is a hub, not traced yet, or there is no history, and never calls a wallet clean', () => {
    const hub = render(<LinkedDevsPanelView data={empty({ status: 'hub' })} />);
    expect(hub).toContain('Its only funder is a hub (a bridge or exchange that paid many wallets), which ties no one together.');
    expect(notes(sample({ funding: { status: 'hub', funder: FUNDER, fundedAt: null, queued: false } }))[0]).toContain('Its funder is a hub');
    const pending = render(<LinkedDevsPanelView data={empty({ status: 'pending', funder: null, queued: true })} />);
    expect(pending).toContain('has not been traced yet; a trace is queued. Not traced is not the same as not linked.');
    expect(pending).not.toContain('No linked deployer');
    const none = render(<LinkedDevsPanelView data={empty({ status: 'none', funder: null })} />);
    expect(none).toContain('No linked deployer among the wallets EKO has traced so far');
    expect(none).toContain('this is not a clean record');
    expect(render(<LinkedDevsPanelView data={empty({ status: 'traced' }, { devIsHub: true })} />)).toContain('paid many wallets itself');
    const off = render(<LinkedDevsPanelView data={empty({ status: 'pending', funder: null }, { available: false })} />);
    expect(off).toContain('Launch history is not kept on this server');
    expect(off).not.toContain('Full view');
    expect(render(<LinkedDevsPanelView data={empty({ status: 'pending', funder: null }, { dev: null })} />)).toContain('deployer is not known yet');
    for (const d of [sample(), empty({ status: 'none', funder: null }), empty({ status: 'hub' })]) {
      const html = render(<LinkedDevsView data={d} />) + render(<LinkedDevsPanelView data={d} />);
      expect(html).not.toMatch(/\bsafe\b|guarantee|innocent|legit|trustworthy/i);
    }
  });

  it('shows the full view: every linked dev with each coin, its first and current verdict, and how it ended', () => {
    const html = render(<LinkedDevsView data={sample()} />);
    expect(html).toContain('2 linked devs · 8 coins · 5 rugged or dumped · 1 honeypot');
    for (const text of ['Funded by', 'RUGC', 'DUMPB', 'Pons', '2026-11-15 10:00 UTC', 'First', 'Now', '6 coins', '3 rugged', 'What the links and outcomes mean', 'not a prediction']) expect(html).toContain(text);
    expect(html.indexOf(FUNDER.slice(-4))).toBeLessThan(html.indexOf('HONEY'));
    const cut = sample({ linked: [{ ...sample().linked[0], launches: 40, truncated: true }] });
    expect(render(<LinkedDevsView data={cut} />)).toContain('Showing the latest 6 of 40 coins');
  });

  it('adds its page and coin panel only while the flag is on', () => {
    const found = featuresFrom({ './features/linked_devs/index.ts': { default: feature } });
    const routes = withFeatures(ROUTES.filter(r => r.path !== '/linked/:address'), found);
    expect(routes.find(r => r.path === '/linked/:address')).toMatchObject({ flag: 'linked_devs', auth: 'public', workspace: 'terminal' });
    expect(enabledRoutes({}).some(r => r.path === '/linked/:address')).toBe(false);
    expect(enabledRoutes({ linked_devs: true }).some(r => r.path === '/linked/:address')).toBe(true);
    expect(enabledRoutes({ linked_devs: true }).filter(r => r.path === '/linked/:address')).toHaveLength(1);
    expect(feature.coin?.section).toMatchObject({ tab: "Who's in", id: 'linked-devs' });
  });
});
