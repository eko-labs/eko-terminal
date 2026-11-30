import { describe, expect, it } from 'vitest';
import { createApi } from '../../lib/api';
import { createMockTransport } from '../../mocks/transport';
import { createConfig } from '../../mocks/responses';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { FEATURES } from '../../features';
import { activeCoinSlots } from '../../components/coinSlots';
import { LinkedDevsSchema, notes, topLine, type LinkedDevs } from './model';
import { demoLinked, demoLinkedForCoin } from './demo';

const on = { linked_devs: true };
const api = () => createApi('/v1', createMockTransport({ flags: on }));
const row = (symbol: string) => createRadarRows().find(r => r.symbol.text === symbol)!;
const devOf = (symbol: string) => createRadarCard(row(symbol).address)!.identity.deployer.toLowerCase();

/** Everything the panel and page can put on screen, as text. */
const visible = (d: LinkedDevs) => [topLine(d.summary), ...notes(d), ...d.linked.flatMap(l => l.coins.flatMap(c => [c.symbol.text, c.name.text, c.launchpad]))];
/** What this feature adds to the screen (the dev itself is the coin page's own deployer, from the radar data). */
const addresses = (d: LinkedDevs) => [d.funding.funder, ...d.linked.flatMap(l => [l.address, ...l.coins.map(c => c.token)])].filter((a): a is `0x${string}` => !!a);
/** A run of four of one character, or any four characters that show up twice. */
const patterned = (a: string) => { const hex = a.slice(2); if (/(.)\1{3}/.test(hex)) return true;
  const seen = new Set<string>(); for (let i = 0; i + 4 <= hex.length; i++) { const k = hex.slice(i, i + 4); if (seen.has(k)) return true; seen.add(k); } return false; };

describe('linked devs in mock mode', () => {
  it("serves the coin page's panel for $FROG: four linked devs and how their coins ended", async () => {
    expect(createConfig('linked_devs').flags.linked_devs).toBe(true);
    const frog = row('FROG'), body = await api().parse(`/v2/coins/${frog.address}/linked-devs`, LinkedDevsSchema);
    expect(body).toMatchObject({ coin: frog.address.toLowerCase(), dev: devOf('FROG'), available: true, funding: { status: 'traced', funder: devOf('RUNE') } });
    expect(topLine(body.summary)).toBe('4 linked devs · 12 coins · 7 rugged or dumped · 1 honeypot');
    expect(body.linked.map(l => [l.address, l.ties])).toEqual([
      [devOf('RUNE'), ['funded_this_dev']], [expect.any(String), ['same_funder']], [devOf('DRIP'), ['same_funder']], [devOf('REEF'), ['funded_by_this_dev']]]);
    // Each linked radar deployer's live coin is there (its page exists in mock mode), newest first, with no outcome yet.
    for (const symbol of ['RUNE', 'DRIP', 'REEF']) {
      const dev = body.linked.find(l => l.address === devOf(symbol))!;
      expect(dev.coins[0]).toMatchObject({ token: row(symbol).address.toLowerCase(), outcome: null });
    }
    const outcomes = new Set(body.linked.flatMap(l => l.coins.map(c => c.outcome)));
    expect(outcomes).toEqual(new Set([null, 'rugged', 'dumped', 'honeypot', 'survived']));
    // A dump measured at one hour, its 24-hour outcome not in yet.
    expect(body.linked.flatMap(l => l.coins).some(c => c.outcome === 'dumped' && c.outcomeHorizon === '1h')).toBe(true);
    for (const l of body.linked) {
      const t = l.coins.map(c => Date.parse(c.launchedAt));
      expect(t).toEqual([...t].sort((a, b) => b - a));
      expect(l.launches).toBe(l.coins.length);
    }
  });

  it('links both ways, and opens the full view of any linked dev', async () => {
    const rune = await api().parse(`/v2/linked-devs/${devOf('RUNE')}`, LinkedDevsSchema);
    expect(rune.funding.status).toBe('hub');
    expect(rune.linked.map(l => l.ties)).toEqual([['funded_by_this_dev'], ['funded_by_this_dev'], ['funded_by_this_dev']]);
    expect(rune.linked.map(l => l.address)).toContain(devOf('FROG'));
    expect(notes(rune).join(' ')).toContain('Its funder is a hub');
    const tide = demoLinked(devOf('REEF'));
    expect(tide.linked.map(l => [l.address, l.ties])).toEqual([[devOf('FROG'), ['funded_this_dev']]]);
    const ghost = demoLinkedForCoin(row('GHOST').address);
    expect(ghost.linked.map(l => l.ties[0])).toEqual(expect.arrayContaining(['same_funder', 'funded_by_this_dev']));
    expect(ghost.linked.map(l => l.address)).toContain(devOf('MOSS'));
  });

  it('shows the honest states: not traced yet, only a hub, and an unknown coin', () => {
    const torch = demoLinkedForCoin(row('TORCH').address);
    expect(torch.funding).toMatchObject({ status: 'pending', queued: true });
    expect(torch.linked.map(l => [l.address, l.ties])).toEqual([[devOf('COMET'), ['funded_by_this_dev']]]);
    expect(notes(torch)[0]).toMatch(/not been traced yet; a trace is queued\. Not traced is not the same as not linked\./);
    const states = new Map<string, LinkedDevs>(createRadarRows().map(r => [r.symbol.text, demoLinkedForCoin(r.address)]));
    const hubOnly = [...states.values()].find(d => d.funding.status === 'hub' && !d.linked.length)!;
    expect(notes(hubOnly)).toContain('Its only funder is a hub (a bridge or exchange that paid many wallets), which ties no one together.');
    expect([...states.values()].some(d => d.funding.status === 'pending' && !d.linked.length)).toBe(true);
    expect([...states.values()].some(d => d.funding.status === 'none' && !d.linked.length)).toBe(true);
    const unknown = demoLinkedForCoin(`0x${'7a'.repeat(20)}`);
    expect(unknown).toMatchObject({ dev: null, linked: [] });
    expect(notes(unknown)).toEqual(["This coin's deployer is not known yet, so there is nothing to link."]);
  });

  it('shows nothing that reads as made up: no placeholder words, no patterned addresses', () => {
    const answers = [...createRadarRows().map(r => demoLinkedForCoin(r.address)), demoLinked(devOf('RUNE'))];
    for (const d of answers) {
      for (const text of visible(d)) expect(text).not.toMatch(/mock|demo|example|sample|test|fake|fixture|placeholder|lorem/i);
      for (const a of addresses(d)) expect(patterned(a), a).toBe(false);
    }
  });

  it('serves nothing while the flag is off, and fills no coin slot', async () => {
    const off = createApi('/v1', createMockTransport({ flags: {} }));
    await expect(off.request(`/v2/coins/${row('FROG').address}/linked-devs`)).rejects.toMatchObject({ status: 404 });
    await expect(off.request(`/v2/linked-devs/${devOf('FROG')}`)).rejects.toMatchObject({ status: 404 });
    const mine = FEATURES.filter(f => f.flag === 'linked_devs');
    expect(activeCoinSlots(mine, {})).toEqual([]);
    expect(activeCoinSlots(mine, on).map(s => Object.keys(s))).toEqual([['section']]);
  });
});
