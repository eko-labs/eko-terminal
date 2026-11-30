import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApi } from '../../lib/api';
import { createMockTransport } from '../../mocks/transport';
import { createConfig } from '../../mocks/responses';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { featureLink } from '../../features';
import { DevProfileSchema, summaryLine } from './model';
import { DEMO_DEV, demoDevProfile } from './mocks';

afterEach(() => vi.unstubAllEnvs());
const api = () => createApi('/v1', createMockTransport());
const frog = () => createRadarRows().find((r) => r.symbol.text === 'FROG')!;

describe('dev profile in mock mode', () => {
  it('serves the featured deployer when VITE_FLAGS turns dev_profile on', async () => {
    vi.stubEnv('VITE_FLAGS', 'dev_profile');
    const body = await api().parse(`/v2/devs/${DEMO_DEV}`, DevProfileSchema);
    expect(summaryLine(body.summary)).toBe('9 launches, 4 reached Danger, 2 still trading');
    expect(body.launches.map((l) => l.symbol.text)).toEqual(['FROG', 'TIDEPOOL', 'RIPTIDE', 'SALTMARSH', 'KELP', 'BRINE', 'DRIFTWOOD', 'URCHIN', 'SHOAL']);
    expect(new Set(body.launches.map((l) => l.ended))).toEqual(new Set(['still_trading', 'pending', 'dev_dumped', 'collapsed', 'survived', 'unsellable', 'no_trades']));
    const times = body.launches.map((l) => Date.parse(l.launchedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(body.crew).toHaveLength(3);
    expect(body.funding.funders.at(-1)?.hub).toBe(true);
  });

  it('serves nothing while the flag is off', async () => {
    vi.stubEnv('VITE_FLAGS', '');
    expect(createConfig().flags.dev_profile).toBe(false);
    await expect(api().request(`/v2/devs/${DEMO_DEV}`)).rejects.toMatchObject({ status: 404 });
  });

  it("reaches the profile from the radar demo coin's deployer line", async () => {
    vi.stubEnv('VITE_FLAGS', 'dev_profile');
    const deployer = createRadarCard(frog().address)!.identity.deployer;
    expect(deployer.toLowerCase()).toBe(DEMO_DEV);
    const to = featureLink('deployer', deployer, createConfig().flags)!;
    expect(to).toBe(`/dev/${deployer}`);
    const body = await api().parse(`/v2/devs/${to.slice(5)}`, DevProfileSchema);
    expect(body.launches[0]).toMatchObject({ token: frog().address.toLowerCase(), ended: 'still_trading' });
  });

  it('gives every radar demo deployer and crew wallet a consistent record of its own', () => {
    for (const row of createRadarRows()) {
      const p = demoDevProfile(createRadarCard(row.address)!.identity.deployer);
      expect(p.summary.launches).toBe(p.launches.length);
      expect(p.summary.launches).toBeGreaterThan(0);
    }
    for (const mate of demoDevProfile(DEMO_DEV).crew) expect(demoDevProfile(mate.address).summary.launches).toBe(mate.launches);
    expect(demoDevProfile(`0x${'1'.repeat(40)}`).launches).toEqual([]);
  });

  it('renders as a Robinhood Chain build with nothing that reads as staged', async () => {
    vi.resetModules(); vi.stubEnv('VITE_EKO_CHAIN', 'robinhood');
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { DevProfileView } = await import('./DevProfile');
    const m = await import('./mocks');
    const view = (address: string) => renderToStaticMarkup(createElement(DevProfileView, { data: m.demoDevProfile(address) }));
    const featured = view(m.DEMO_DEV);
    expect(featured).toContain(`href="https://robinhoodchain.blockscout.com/address/${m.DEMO_DEV}"`);
    for (const text of ['on Robinhood Chain', 'Pons', 'Pangea']) expect(featured).toContain(text);
    for (const text of ['Elysium', 'HYPE', 'Montra']) expect(featured).not.toContain(text);
    const profiles = [m.DEMO_DEV, ...m.demoDevProfile(m.DEMO_DEV).crew.map((c) => c.address), ...createRadarRows().map((r) => createRadarCard(r.address)!.identity.deployer)];
    for (const address of profiles) {
      const visible = view(address).replace(/<[^>]+>/g, ' ');
      // The names of EKO's own checks (Fake volume, Fake market cap) are product words, not staging.
      expect(visible.replace(/Fake (volume|market cap)/g, '')).not.toMatch(/mock|demo|example|sample|test|fake/i);
      const p = m.demoDevProfile(address);
      for (const a of [p.address, ...p.launches.map((l) => l.token), ...p.crew.map((c) => c.address), ...p.funding.funders.map((f) => f.address)])
        expect(a.toLowerCase(), a).not.toMatch(/(..)\1{3}|(.)\2{4}/);
    }
  });
});
