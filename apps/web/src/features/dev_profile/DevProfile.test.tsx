import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { createCoinCard, createPublicConfig } from '../../mocks/fixtures';
import { useShell } from '../../store/shell';
import { featureLink, featuresFrom } from '../../features';
import { enabledRoutes, withFeatures, ROUTES } from '../../routes';
import { CoinOverview } from '../../pages/terminal/CoinCard';
import feature from './index';
import { DevProfileView } from './DevProfile';
import { DevProfileSchema, summaryLine, type DevProfile } from './model';

// Server rendering reads Zustand's initial snapshot; select the seeded state so the flag can be turned on in a test.
vi.mock('../../store/shell', async importOriginal => {
  const actual = await importOriginal<typeof import('../../store/shell')>();
  return { ...actual, useShell: Object.assign((select: (state: ReturnType<typeof actual.useShell.getState>) => unknown) => select(actual.useShell.getState()), actual.useShell) };
});

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as const;
const u = (text: string) => ({ text, truncated: false, flags: [] });
const DEV = '0x00000000000000000000000000000000000000D0';
const launch = (n: number, symbol: string, ended: string, over: Record<string, unknown> = {}) => ({ token: A(n), name: u(`${symbol} coin`), symbol: u(symbol), launchpad: 'montra',
  launchedAt: '2026-11-15T10:00:00.000Z', block: 100 + n, firstVerdict: 'clear', strongestVerdict: 'danger', flags: [{ id: 'dev_dump', level: 'danger' }], ended, endedAt: null, source: 'live', ...over });
/** The shape GET /v2/devs/:address answers (apps/edge/test/features/dev_profile). */
const sample = (over: Partial<DevProfile> = {}): DevProfile => DevProfileSchema.parse({
  address: DEV, available: true,
  summary: { launches: 12, danger: 9, stillTrading: 2, ended: { unsellable: 1, collapsed: 3, dev_dumped: 5, survived: 0, no_trades: 1, pending: 0 } },
  launches: [launch(1, 'LIVE', 'still_trading', { strongestVerdict: 'monitor', flags: [] }), launch(2, 'DUMP', 'dev_dumped', { endedAt: '2026-11-16T10:00:00.000Z' }),
    launch(3, 'OLD', 'collapsed', { firstVerdict: null, strongestVerdict: null, flags: [], source: 'replay' })],
  truncated: false,
  funding: { status: 'traced', funders: [{ address: A(0xf0), launches: 1, fundedAt: '2026-11-01T00:00:00.000Z', tx: '0xab', hub: false }] },
  crew: [{ address: A(0xd1), launches: 4, relation: 'same_funder' }, { address: A(0xd2), launches: 1, relation: 'funded_by_this' }],
  coverage: { since: '2026-10-01T00:00:00.000Z', horizon: '24h' }, ...over });
const empty = (available = true) => sample({ available, summary: { launches: 0, danger: 0, stillTrading: 0, ended: { unsellable: 0, collapsed: 0, dev_dumped: 0, survived: 0, no_trades: 0, pending: 0 } },
  launches: [], funding: { status: 'pending', funders: [] }, crew: [] });

afterEach(() => useShell.setState({ config: null }));

describe('dev profile page', () => {
  it('leads with the summary line and lists launches newest first with verdicts and measured endings', () => {
    expect(summaryLine(sample().summary)).toBe('12 launches, 9 reached Danger, 2 still trading');
    const html = render(<DevProfileView data={sample()} />);
    expect(html).toContain('12 launches, 9 reached Danger, 2 still trading');
    expect(html.indexOf('LIVE')).toBeLessThan(html.indexOf('DUMP'));
    for (const text of ['Still trading', 'Dev dumped', 'Price collapsed', 'Montra', 'Not checked', 'replayed', 'Dev dump', `href="/coin/${A(2)}"`]) expect(html).toContain(text);
    expect(html).toContain('2026-11-16 10:00 UTC');
  });

  it('shows who funded the wallet and its crew with their own launch counts, linking to their profiles', () => {
    const html = render(<DevProfileView data={sample()} />);
    expect(html).toContain('Funded by'); expect(html).toContain(`href="/dev/${A(0xf0)}"`);
    expect(html).toContain('Same funder'); expect(html).toContain('4 launches');
    expect(html).toContain('Funded by this wallet'); expect(html).toContain('1 launch<');
  });

  it('says plainly when nothing is recorded, when funding is untraced, and when the server keeps no history', () => {
    const html = render(<DevProfileView data={empty()} />);
    expect(html).toContain('No launches recorded for this wallet.');
    expect(html).toContain('EKO has recorded no launch by this wallet.');
    expect(html).toContain('has not been traced yet');
    expect(html).not.toContain('How they ended');
    const off = render(<DevProfileView data={empty(false)} />);
    expect(off).toContain('Launch history is not kept on this server');
    expect(off).not.toContain('Funding and crew');
  });

  it('keeps to measured wording', () => {
    const html = render(<DevProfileView data={sample()} />).toLowerCase();
    for (const word of ['scam', 'rug', 'fraud', 'safe', 'guaranteed', 'pulled']) expect(html).not.toContain(word);
  });
});

describe('dev profile feature', () => {
  const found = featuresFrom({ './features/dev_profile/index.ts': { default: feature } });
  it('adds /dev/:address only while dev_profile is on', () => {
    const routes = withFeatures(ROUTES, found);
    expect(routes.find(r => r.path === '/dev/:address')).toMatchObject({ flag: 'dev_profile', workspace: 'terminal' });
    expect(enabledRoutes({}).some(r => r.path === '/dev/:address')).toBe(false);
  });
  it("points the coin page's deployer line at the profile only while the flag is on", () => {
    expect(featureLink('deployer', DEV, { dev_profile: true }, found)).toBe(`/dev/${DEV}`);
    expect(featureLink('deployer', DEV, {}, found)).toBeNull();
    const base = createCoinCard(), deployer = A(0xd0);
    const card = { ...base, identity: { ...base.identity, deployer } };
    const page = () => render(<CoinOverview card={card} verdict={card.verdict} flows={[card.flow]} evidenceOpen={false} />);
    expect(page()).toContain(`href="/deployer/${deployer}"`);
    const config = createPublicConfig();
    useShell.setState({ config: { ...config, flags: { ...config.flags, dev_profile: true } } });
    expect(page()).toContain(`href="/dev/${deployer}"`);
    expect(page()).not.toContain(`href="/deployer/${deployer}"`);
  });
});
