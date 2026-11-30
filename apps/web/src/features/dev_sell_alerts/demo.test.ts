import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlertSchema, WsServerSchema, type WsServer } from '@eko/shared';
import { createApi } from '../../lib/api';
import { createMockTransport } from '../../mocks/transport';
import { ALERT_GAP_MS, MockChannelSocket } from '../../mocks/socket';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { createConfig } from '../../mocks/responses';
import { coinLedger } from '../../mocks/demo/ledger';
import { createDevSellDemo, patterned } from './demo';
import { AccountViewSchema, CoinSellsSchema, SettingsSchema } from './model';

afterEach(() => { vi.useRealTimers(); });
const on = { dev_sell_alerts: true };
const pons = () => createRadarRows().filter(r => r.launchpad === 'pons');

describe('dev sell alerts in mock mode', () => {
  it('serves recent alerts on the mock radar’s coins, with both levels, while the flag is on', async () => {
    expect(createConfig('dev_sell_alerts').flags.dev_sell_alerts).toBe(true);
    const api = createApi('/v1', createMockTransport({ flags: on }));
    const view = await api.parse('/dev-sell-alerts', AccountViewSchema);
    expect(view.settings).toEqual({ watched: true, bags: true });
    expect(view.recent.length).toBeGreaterThanOrEqual(6);
    const coins = new Set(pons().map(r => r.address.toLowerCase()));
    for (const a of view.recent) { expect(a.kind).toBe('dev_sell'); expect(coins.has(a.coin!)).toBe(true); expect(a.title).toMatch(/^(Dev sold|A |\d+ )/); }
    expect(new Set(view.recent.map(a => a.level))).toEqual(new Set(['monitor', 'danger']));
    expect(view.recent.map(a => a.ts)).toEqual([...view.recent.map(a => a.ts)].sort().reverse());
    expect(view.recent.some(a => /^\d+ sniper wallets sold \d+(\.\d)?% of supply in 1 minute$/.test(a.title))).toBe(true);
    expect(view.recent.some(a => /^Dev sold 42% of their \$WREN \(\d+(\.\d+)? (ETH|HYPE)\)$/.test(a.title))).toBe(true);
    // Settings change offline too.
    expect(await api.parse('/dev-sell-alerts/settings', SettingsSchema, { method: 'PUT', body: { watched: false, bags: true } })).toEqual({ watched: false, bags: true });
    expect((await api.parse('/dev-sell-alerts', AccountViewSchema)).settings.watched).toBe(false);
  });
  it('fills the coin page’s list for those coins, with the dev as the coin’s deployer, and an empty one elsewhere', async () => {
    const api = createApi('/v1', createMockTransport({ flags: on }));
    const view = await api.parse('/dev-sell-alerts', AccountViewSchema);
    const wren = view.recent.find(a => a.symbol?.text === 'WREN')!;
    const coin = await api.parse(`/v2/coins/${wren.coin}/dev-sells`, CoinSellsSchema);
    expect(coin.rows.length).toBeGreaterThan(0);
    expect(coin.rows[0]!.roles).toEqual(['dev']);
    expect(coin.rows[0]!.wallet).toBe(createRadarCard(wren.coin!)!.identity.deployer.toLowerCase());
    expect(coin.dev.sells).toBeGreaterThan(0);
    // A coin whose dev never sold says so, and a coin EKO does not follow has no sells.
    const holding = pons().find(r => coinLedger(r.address)!.dev.sells.length === 0)!, held = await api.parse(`/v2/coins/${holding.address}/dev-sells`, CoinSellsSchema);
    expect(held.dev).toMatchObject({ sells: 0, soldShare: 0 }); expect(held.rows.some(r => r.roles.includes('dev'))).toBe(false);
    expect((await api.parse('/v2/coins/0x2b8e5d61c0f7a4932de1b6c58f0a73e4d91c26b7/dev-sells', CoinSellsSchema)).rows).toEqual([]);
  });
  it('shows nothing that reads as made up: no placeholder words, no patterned addresses or hashes', async () => {
    const api = createApi('/v1', createMockTransport({ flags: on }));
    const view = await api.parse('/dev-sell-alerts', AccountViewSchema);
    const rows = (await Promise.all([...new Set(view.recent.map(a => a.coin!))].map(c => api.parse(`/v2/coins/${c}/dev-sells`, CoinSellsSchema)))).flatMap(c => c.rows);
    for (const text of view.recent.flatMap(a => [a.title, a.body, a.symbol?.text ?? ''])) expect(text).not.toMatch(/mock|demo|example|sample|test|fake|fixture|placeholder/i);
    const generated = rows.filter(r => !r.roles.includes('dev'));
    expect(generated.length).toBeGreaterThan(3);
    // Every address on screen: generated wallets, transactions, and the coins and deployers the alerts point at.
    for (const h of [...rows.map(r => r.wallet), ...rows.map(r => r.tx), ...view.recent.flatMap(a => [a.coin!, a.wallet!])]) expect(patterned(h)).toBe(false);
    for (const r of rows) { expect(r.tx).toMatch(/^0x[0-9a-f]{64}$/); expect(r.wallet).toMatch(/^0x[0-9a-f]{40}$/); }
    expect(new Set(rows.map(r => r.tx)).size).toBe(rows.length);
    expect(patterned('0x12341234')).toBe(true); expect(patterned('0xaaaab')).toBe(true); expect(patterned('0x0123456789abcdef')).toBe(false);
  });
  it('serves nothing for the feature while its flag is off', async () => {
    const api = createApi('/v1', createMockTransport({ flags: {} }));
    await expect(api.parse('/dev-sell-alerts', AccountViewSchema)).rejects.toMatchObject({ status: 404 });
  });
  it('stays the coins\' own story over time: the same alerts and sells a minute later', () => {
    const demo = createDevSellDemo(), recent = () => (demo.fetch!({ method: 'GET', route: '/dev-sell-alerts', query: new URLSearchParams(), body: undefined })!.body as { recent: { id: string }[] }).recent;
    expect(createDevSellDemo().fetch!({ method: 'GET', route: '/dev-sell-alerts', query: new URLSearchParams(), body: undefined })!.body).toMatchObject({ recent: recent() });
  });
  it('pushes the newest dev sell alert once on the alerts channel of the mock socket, and nothing more', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    const socket = new MockChannelSocket(on), events: WsServer[] = [];
    socket.on((e) => { events.push(WsServerSchema.parse(e)); });
    socket.connect(); socket.send({ op: 'sub', ch: ['alerts'] });
    const pushed = () => events.flatMap(e => e.t === 'ev' && e.ch === 'alerts' && e.kind === 'alert' && (e.data as { kind: string }).kind === 'dev_sell' ? [AlertSchema.parse(e.data)] : []);
    await vi.advanceTimersByTimeAsync(ALERT_GAP_MS * 2);
    expect(pushed()).toHaveLength(1);
    expect(pushed()[0]!.body).toMatch(/Check the coin before you trade\.$/);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pushed()).toHaveLength(1);
    socket.close();
  });
});
