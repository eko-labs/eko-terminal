import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlertSchema, WsServerSchema, type WsServer } from '@eko/shared';
import { createApi } from '../../lib/api';
import { createMockTransport } from '../../mocks/transport';
import { ALERT_GAP_MS, MockChannelSocket } from '../../mocks/socket';
import { createRadarRows } from '../../mocks/demo/radar';
import { createConfig } from '../../mocks/responses';
import { createWalletTrackerDemo, DEMO_TICK_MS, DEMO_WALLETS } from './demo';
import { FeedSchema, TrackedListSchema, TrackedWalletSchema } from './model';

afterEach(() => { vi.useRealTimers(); });
const on = { wallet_tracker: true };

describe('wallet tracker in mock mode', () => {
  it('serves three example wallets and a feed of example coins with mixed verdicts while the flag is on', async () => {
    expect(createConfig('wallet_tracker').flags.wallet_tracker).toBe(true);
    const api = createApi('/v1', createMockTransport({ flags: on }));
    const list = await api.parse('/tracked-wallets', TrackedListSchema);
    expect(list.items.map(w => w.nickname.text)).toEqual(DEMO_WALLETS.map(w => w.nickname));
    expect(list.items.filter(w => w.alerts)).toHaveLength(1);
    const { rows } = await api.parse('/tracked-wallets/feed', FeedSchema);
    expect(rows.length).toBeGreaterThan(10);
    const coins = new Set(createRadarRows().map(r => r.address.toLowerCase())), wallets = new Set(DEMO_WALLETS.map(w => w.wallet));
    for (const r of rows) { expect(coins.has(r.coin)).toBe(true); expect(wallets.has(r.wallet)).toBe(true); expect(r.nickname?.text).toBeTruthy(); }
    expect(new Set(rows.map(r => r.verdict)).size).toBeGreaterThanOrEqual(3);
    expect(new Set(rows.map(r => r.side))).toEqual(new Set(['buy', 'sell']));
    // Pons coins, sized in the native coin and USD.
    const pons = new Set(createRadarRows().filter(r => r.launchpad === 'pons').map(r => r.address.toLowerCase()));
    expect(new Set(rows.map(r => r.coin)).size).toBe(6);
    for (const r of rows) { expect(pons.has(r.coin)).toBe(true); expect(r.native).toBeGreaterThan(0); expect(r.usd).toBeGreaterThan(0); }
    // Newest first.
    expect(rows.map(r => r.ts)).toEqual([...rows.map(r => r.ts)].sort((a, b) => b - a));
    // Adding and removing works offline too.
    const added = await api.parse('/tracked-wallets', TrackedWalletSchema, { method: 'POST', body: { wallet: `0x${'9'.repeat(40)}`, nickname: 'Fourth', alerts: false } });
    expect(added.nickname.text).toBe('Fourth');
    await api.request(`/tracked-wallets/0x${'9'.repeat(40)}`, { method: 'DELETE' });
    expect((await api.parse('/tracked-wallets', TrackedListSchema)).items).toHaveLength(3);
  });
  it('shows nothing that reads as made up: no placeholder words, no patterned addresses or hashes', async () => {
    const api = createApi('/v1', createMockTransport({ flags: on }));
    const list = await api.parse('/tracked-wallets', TrackedListSchema), { rows } = await api.parse('/tracked-wallets/feed', FeedSchema);
    const visible = [...list.items.map(w => w.nickname.text), ...rows.flatMap(r => [r.symbol.text, r.nickname?.text ?? ''])];
    for (const text of visible) expect(text).not.toMatch(/mock|demo|example|sample|test|fake/i);
    const patterned = (hex: string) => /(..)\1{5,}/.test(hex.slice(2)) || /(.)\1{7,}/.test(hex.slice(2));
    for (const a of [...list.items.map(w => w.wallet), ...rows.map(r => r.tx)]) expect(patterned(a)).toBe(false);
    expect(new Set(rows.map(r => r.tx)).size).toBe(rows.length);
    for (const r of rows) expect(r.tx).toMatch(/^0x[0-9a-f]{64}$/);
  });
  it('serves nothing for the feature while its flag is off', async () => {
    const api = createApi('/v1', createMockTransport({ flags: {} }));
    await expect(api.parse('/tracked-wallets', TrackedListSchema)).rejects.toMatchObject({ status: 404 });
  });
  it('ticks: a new trade lands every few seconds', () => {
    let now = 1_800_000_000_000;
    const demo = createWalletTrackerDemo(() => now), feed = () => (demo.fetch!({ method: 'GET', route: '/tracked-wallets/feed', query: new URLSearchParams(), body: undefined })!.body as { rows: { tx: string }[] }).rows;
    const before = feed();
    now += DEMO_TICK_MS;
    const after = feed();
    expect(after[0]!.tx).not.toBe(before[0]!.tx);
    expect(after[1]!.tx).toBe(before[0]!.tx);
  });
  it('pushes tracked-buy alerts on the alerts channel of the mock socket', async () => {
    // The demo started its clock when it loaded (real time); the fake clock carries on from a minute later.
    const real = Date.now();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(real + 60_000);
    const socket = new MockChannelSocket(on), events: WsServer[] = [];
    socket.on((e) => { events.push(WsServerSchema.parse(e)); });
    socket.connect(); socket.send({ op: 'sub', ch: ['alerts'] });
    const tracked = () => events.flatMap(e => e.t === 'ev' && e.ch === 'alerts' && e.kind === 'alert' && (e.data as { kind: string }).kind === 'wallet_trade' ? [AlertSchema.parse(e.data)] : []);
    await vi.advanceTimersByTimeAsync(ALERT_GAP_MS + 100);
    expect(tracked()).toHaveLength(1);
    expect(tracked()[0]).toMatchObject({ kind: 'wallet_trade', wallet: DEMO_WALLETS[0]!.wallet, title: `Tracked wallet ${DEMO_WALLETS[0]!.nickname} bought` });
    expect(tracked()[0]!.body).not.toMatch(/smart money|guarantee|\bsafe\b/i);
    // Every third trade is a buy by the wallet with alerts on.
    await vi.advanceTimersByTimeAsync(Math.max(DEMO_TICK_MS * 3, ALERT_GAP_MS * 2));
    expect(tracked().length).toBeGreaterThanOrEqual(2);
    socket.send({ op: 'unsub', ch: ['alerts'] });
    const n = tracked().length;
    await vi.advanceTimersByTimeAsync(DEMO_TICK_MS * 6);
    expect(tracked()).toHaveLength(n);
    socket.close();
  });
  it('keeps the feature off the mock socket while its flag is off', async () => {
    vi.useFakeTimers();
    const socket = new MockChannelSocket({}), events: WsServer[] = [];
    socket.on((e) => { events.push(e); });
    socket.connect(); socket.send({ op: 'sub', ch: ['alerts'] });
    await vi.advanceTimersByTimeAsync(DEMO_TICK_MS * 3);
    expect(events.some(e => e.t === 'ev' && (e.data as { kind?: string }).kind === 'wallet_trade')).toBe(false);
    socket.close();
  });
});
