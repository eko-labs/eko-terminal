import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { getAddress, type Address, type Hex } from 'viem';
import { loadElysiumRegistry } from '@eko/chain';
import { AlertSchema, ELYSIUM_CHAIN_ID } from '@eko/shared';
import { AccountStore } from '../../../src/accounts.js';
import { AlertInbox } from '../../../src/alerts.js';
import { HistoryStore } from '../../../src/history.js';
import { Tracker, type CoinState, type Rpc } from '../../../src/tracker.js';
import { Edge } from '../../../src/service.js';
import { buildServer } from '../../../src/server.js';
import type { FeatureContext } from '../../../src/features/index.js';
import dev_sell_alerts, { COOLDOWN_SEC, PER_HOUR, setup } from '../../../src/features/dev_sell_alerts/index.js';
import { alertText, aggregate, levelOf, RULES, SellWindow } from '../../../src/features/dev_sell_alerts/events.js';
import { insiderSells, launchInsiders, linkedToDev, type FundingLookup, type InsiderSell } from '../../../src/insiders.js';

const registry = loadElysiumRegistry();
const host = 'eko.test', json = { host, 'content-type': 'application/json' };
const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const MANAGER = addr(0xaa01), LAUNCHER = addr(0xaa02), ROUTER = addr(0xaa03);
const DEV = addr(0xd001), DEV_FUNDER = addr(0xd0f0), HUB = addr(0xd0b0);
const S1 = addr(0x5001), S2 = addr(0x5002), B1 = addr(0xb001), B2 = addr(0xb002), B3 = addr(0xb003);
const L1 = addr(0x1001), L2 = addr(0x1002), H1 = addr(0x1003), OUT = addr(0x0e01);
const NOW = 1_800_000_000, LAUNCH_BLOCK = 1000, SUPPLY = 1_000_000n;
const lc = (a: string) => a.toLowerCase();

/** A coin as the tracker holds it: supply of 1,000,000 base units, so 10,000 units are 1% of supply. */
function coinState(token: Address, symbol: string, creator: Address = DEV): CoinState {
  return { token, symbol, name: symbol, manager: MANAGER, launcher: LAUNCHER, creator, supply: SUPPLY, trades: [], flows: [], ts: NOW - 3600, block: LAUNCH_BLOCK,
    tx: `0x${'0'.repeat(63)}1` as Hex, graduated: false, quote: '0x0000000000000000000000000000000000000000' } as unknown as CoinState;
}
let txn = 0;
/** A swap through a router: the pool pays the router, the router pays the wallet (a buy), or the reverse (a sell). */
function swap(coin: CoinState, wallet: Address, side: 'buy' | 'sell', units: bigint, hype: number, at: { block: number; ts: number }) {
  const tx = `0x${(++txn).toString(16).padStart(64, '7')}` as Hex;
  coin.trades.push({ ts: at.ts, block: at.block, tx, sender: ROUTER, side, hype, tokens: Number(units), priceHype: hype / Number(units) });
  const legs = side === 'buy' ? [[MANAGER, ROUTER], [ROUTER, wallet]] : [[wallet, ROUTER], [ROUTER, MANAGER]];
  for (const [from, to] of legs) coin.flows.push({ tx, block: at.block, ts: at.ts, from: lc(from!), to: lc(to!), value: units });
  return tx;
}
/** One transaction that buys for several wallets (a bundler): the router splits one buy among them. */
function bundleBuy(coin: CoinState, wallets: Address[], units: bigint, hype: number, at: { block: number; ts: number }) {
  const tx = `0x${(++txn).toString(16).padStart(64, '7')}` as Hex;
  coin.trades.push({ ts: at.ts, block: at.block, tx, sender: ROUTER, side: 'buy', hype, tokens: Number(units) * wallets.length, priceHype: hype / Number(units) / wallets.length });
  coin.flows.push({ tx, block: at.block, ts: at.ts, from: lc(MANAGER), to: lc(ROUTER), value: units * BigInt(wallets.length) });
  for (const w of wallets) coin.flows.push({ tx, block: at.block, ts: at.ts, from: lc(ROUTER), to: lc(w), value: units });
  return tx;
}
const early = (blocks: number) => ({ block: LAUNCH_BLOCK + blocks, ts: NOW - 3600 + blocks });
/** The launch: dev 20%, two snipers (5% and 4%), three wallets one transaction bought for (1% each), three later buyers whose funding is looked up, an outsider. */
function launched(token = addr(0xee01), symbol = 'MEME', creator: Address = DEV) {
  const c = coinState(token, symbol, creator);
  swap(c, creator, 'buy', 200_000n, 4, early(0));
  swap(c, S1, 'buy', 50_000n, 1, early(2)); swap(c, S2, 'buy', 40_000n, 1, early(3));
  bundleBuy(c, [B1, B2, B3], 10_000n, 0.6, early(20));
  swap(c, L1, 'buy', 30_000n, 0.6, early(100)); swap(c, L2, 'buy', 60_000n, 1.2, early(101)); swap(c, H1, 'buy', 30_000n, 0.6, early(102));
  swap(c, OUT, 'buy', 100_000n, 2, early(200));
  return c;
}
const funding: FundingLookup = (w) => ({
  [lc(L1)]: { funder: DEV, fundedTs: NOW - 9000, hub: false }, [lc(L2)]: { funder: DEV_FUNDER, fundedTs: NOW - 9000, hub: false },
  [lc(DEV)]: { funder: DEV_FUNDER, fundedTs: NOW - 9500, hub: false }, [lc(H1)]: { funder: HUB, fundedTs: NOW - 9000, hub: true },
} as Record<string, { funder: string; fundedTs: number; hub: boolean }>)[lc(w)];
const opts = { excluded: [] as Address[], sniperBlocks: 10, bundle: { firstBlocks: 35, fundingWindowH: 24, minWallets: 3 }, funding };

describe('who counts as an insider', () => {
  it('names the dev, launch snipers, one-transaction bundles and wallets tied to the dev by funding (never through a hub)', () => {
    const c = launched();
    // Three wallets buying in one block, each in its own transaction (copy traders): not a bundle.
    const C = [addr(0xc001), addr(0xc002), addr(0xc003)];
    for (const w of C) swap(c, w, 'buy', 1_000n, 0.02, early(25));
    const roles = launchInsiders(c, opts);
    for (const w of C) expect(roles.get(lc(w))?.has('bundle') ?? false).toBe(false);
    expect([...roles.get(lc(DEV))!]).toEqual(['dev']);
    expect([...roles.get(lc(S1))!]).toEqual(['sniper']); expect([...roles.get(lc(S2))!]).toEqual(['sniper']);
    for (const b of [B1, B2, B3]) expect([...roles.get(lc(b))!]).toEqual(['bundle']);
    expect(roles.has(lc(OUT))).toBe(false); expect(roles.has(lc(L1))).toBe(false);
    expect(linkedToDev(c, L1, funding)).toBe(true);   // funded by the dev
    expect(linkedToDev(c, L2, funding)).toBe(true);   // shares the dev's funder
    expect(linkedToDev(c, H1, funding)).toBe(false);  // funded by a hub
    expect(linkedToDev(c, OUT, funding)).toBe(false); // never traced
    expect(linkedToDev(c, L1, undefined)).toBe(false);
  });
  it('groups early buyers paid by one funder (not a hub) as a bundle', () => {
    const c = coinState(addr(0xee02), 'TWO'), F = addr(0xf001), W = [addr(0xc001), addr(0xc002), addr(0xc003)];
    W.forEach((w, i) => swap(c, w, 'buy', 10_000n, 0.1, early(12 + i)));
    const paid: FundingLookup = (w) => W.map(lc).includes(lc(w)) ? { funder: F, fundedTs: NOW - 4000, hub: false } : undefined;
    expect(W.every(w => launchInsiders(c, { ...opts, funding: paid }).get(lc(w))?.has('bundle'))).toBe(true);
    const hub: FundingLookup = (w) => { const f = paid(w); return f && { ...f, hub: true }; };
    expect(W.some(w => launchInsiders(c, { ...opts, funding: hub }).has(lc(w)))).toBe(false);
  });
  it('measures a sell against what the wallet held right before it', () => {
    const c = launched(), roles = launchInsiders(c, opts), at = { block: 5000, ts: NOW + 10 };
    swap(c, DEV, 'sell', 84_000n, 1.8, at);
    swap(c, OUT, 'sell', 50_000n, 1, at);
    const sells = insiderSells(c, c.trades.slice(-2), [], w => [...(roles.get(lc(w)) ?? [])]);
    expect(sells).toHaveLength(1);
    expect(sells[0]).toMatchObject({ wallet: lc(DEV), roles: ['dev'], soldShare: 0.084, ofPosition: 0.42, heldShare: 0.116, native: 1.8, before: 200_000n, now: 116_000n });
  });
});

const sell = (over: Partial<InsiderSell>): InsiderSell => ({ wallet: lc(DEV), roles: ['dev'], tx: `0x${'ab'.repeat(32)}` as Hex, block: 1, ts: NOW, sold: 0n, before: 0n, now: 0n,
  soldShare: 0, ofPosition: 0, heldShare: 0, native: 0, ...over });

describe('when sells become an alert', () => {
  it('ignores crumbs: under 1% of supply, or under 10% of what the sellers held', () => {
    expect(levelOf({ group: 'dev', soldShare: 0.009, ofPosition: 1 })).toBeNull();
    expect(levelOf({ group: 'dev', soldShare: 0.03, ofPosition: 0.09 })).toBeNull();
    expect(levelOf({ group: 'dev', soldShare: RULES.minSupplyShare, ofPosition: RULES.minPositionShare })).toBe('monitor');
    expect(levelOf({ group: 'insiders', soldShare: 0.049, ofPosition: 1 })).toBe('monitor');
    expect(levelOf({ group: 'insiders', soldShare: 0.05, ofPosition: 0.2 })).toBe('danger');
    expect(levelOf({ group: 'dev', soldShare: 0.02, ofPosition: 0.5 })).toBe('danger');
  });
  it('adds up a group’s sells within five minutes, then starts again', () => {
    const w = new SellWindow();
    const s1 = sell({ wallet: lc(S1), roles: ['sniper'], tx: `0x${'01'.repeat(32)}` as Hex, ts: NOW, sold: 8000n, before: 50_000n, soldShare: 0.008, heldShare: 0.042, native: 0.3 });
    expect(w.add('c', [s1])).toEqual([]);
    const s2 = sell({ wallet: lc(S2), roles: ['sniper'], tx: `0x${'02'.repeat(32)}` as Hex, ts: NOW + 40, sold: 30_000n, before: 40_000n, soldShare: 0.03, heldShare: 0.01, native: 1.1 });
    const [e] = w.add('c', [s2]);
    expect(e).toMatchObject({ group: 'insiders', level: 'monitor', wallets: [lc(S1), lc(S2)], firstTx: s1.tx, roles: { sniper: 2 } });
    expect(e!.soldShare).toBeCloseTo(0.038); expect(e!.ofPosition).toBeCloseTo(38_000 / 90_000, 3);
    expect(alertText(e!, 'MEME', 'ETH', 'watched')).toEqual({ title: '2 sniper wallets sold 3.8% of supply in 1 minute',
      body: 'They sold 42% of what they held, for 1.4 ETH. You watch this coin. Check the coin before you trade.' });
    expect(w.size).toBe(0);
    // A crumb older than the window does not count toward a later sell.
    w.add('c', [sell({ ts: NOW, sold: 5000n, before: 200_000n, soldShare: 0.005 })]);
    expect(w.add('c', [sell({ ts: NOW + RULES.windowSec + 1, tx: `0x${'03'.repeat(32)}` as Hex, sold: 6000n, before: 195_000n, soldShare: 0.006 })])).toEqual([]);
    w.prune(NOW + 10_000); expect(w.size).toBe(0);
  });
  it('words a dev sell as in the alert: share of their bag, the size, and what they still hold', () => {
    const e = { ...aggregate('c', 'dev', [sell({ sold: 84_000n, before: 200_000n, soldShare: 0.084, heldShare: 0.116, native: 1.8 })]), level: 'danger' as const };
    expect(alertText(e, 'MEME', 'ETH', 'bag')).toEqual({ title: 'Dev sold 42% of their $MEME (1.8 ETH)',
      body: 'That is 8.4% of supply. They still hold 12% of supply. Your wallet holds this coin. Check the coin before you trade.' });
    const all = { ...aggregate('c', 'dev', [sell({ sold: 200_000n, before: 200_000n, soldShare: 0.2, native: 4 })]), level: 'danger' as const };
    expect(alertText(all, '', 'HYPE', 'watched').title).toBe('Dev sold all of their coins (4 HYPE)');
    expect(alertText(all, '', 'HYPE', 'watched').body).toContain('They hold none of it now.');
    const mixed = { ...aggregate('c', 'insiders', [sell({ wallet: lc(S1), roles: ['sniper'], sold: 30_000n, before: 50_000n, soldShare: 0.03 }),
      sell({ wallet: lc(L1), roles: ['linked'], tx: `0x${'04'.repeat(32)}` as Hex, sold: 30_000n, before: 30_000n, soldShare: 0.03 })]), level: 'danger' as const };
    expect(alertText(mixed, 'MEME', 'ETH', 'watched').title).toBe('2 insider wallets sold 6% of supply');
    expect(alertText(mixed, 'MEME', 'ETH', 'watched').body).toContain('They are 1 sniper wallet, 1 wallet tied to the dev.');
    for (const t of [e, all, mixed]) expect(JSON.stringify(alertText(t, 'X', 'ETH', 'bag'))).not.toMatch(/\bsafe\b|guarantee|will (dump|drop|pump)|rug-proof/i);
  });
});

async function rig() {
  const store = new HistoryStore(':memory:'), accounts = new AccountStore(store.db), alerts = new AlertInbox();
  const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
  const tracker = new Tracker(rpc, registry);
  const edge = new Edge(tracker, rpc, registry, { latest: 2, get: async () => 2 });
  let clock = NOW;
  let handle!: ReturnType<typeof setup>;
  const app = buildServer(edge, { store, accounts, alerts, features: [{ flag: 'dev_sell_alerts', register: (ctx: FeatureContext) => { handle = setup(ctx, { now: () => clock }); } }] });
  const signIn = async (key = generatePrivateKey()) => {
    const wallet = privateKeyToAccount(key);
    const n = (await app.inject({ method: 'POST', url: '/v1/auth/siwe/nonce', headers: { host } })).json();
    const message = createSiweMessage({ domain: n.domain, address: wallet.address, statement: 'Sign in to EKO.', uri: n.uri, version: '1', chainId: ELYSIUM_CHAIN_ID, nonce: n.nonce,
      issuedAt: new Date(n.issuedAt), expirationTime: new Date(n.expirationTime) });
    const res = await app.inject({ method: 'POST', url: '/v1/auth/siwe/verify', headers: json, payload: { message, signature: await wallet.signMessage({ message }) } });
    expect(res.statusCode).toBe(200);
    return { headers: { ...json, cookie: String(res.headers['set-cookie']).split(';')[0]! }, wallet: wallet.address, id: res.json().account.id as string };
  };
  const track = (c: CoinState) => { tracker.coins.set(lc(c.token), c); return c; };
  const watch = (headers: Record<string, string>, coin: string) => app.inject({ method: 'POST', url: '/v1/watch', headers, payload: { kind: 'coin', target: coin } });
  const inbox = (id: string) => alerts.page(id).rows.map(a => AlertSchema.parse(a));
  return { app, store, alerts, edge, signIn, track, watch, inbox, handle: () => handle, at: (sec: number) => { clock = NOW + sec; return { block: 5000 + sec, ts: clock }; } };
}

describe('dev sell alerts API', () => {
  it('alerts accounts that watch the coin, or whose wallet holds it, and no one else', async () => {
    const r = await rig();
    const watcher = await r.signIn(), other = await r.signIn(), holderKey = generatePrivateKey(), holder = await r.signIn(holderKey);
    const c = r.track(launched());
    swap(c, holder.wallet, 'buy', 20_000n, 0.5, early(300));
    expect((await r.watch(watcher.headers, c.token)).statusCode).toBe(200);
    // A sell from before the edge started never alerts (a restart replays the last hour).
    swap(c, DEV, 'sell', 50_000n, 1, { block: 4000, ts: NOW - 30 });
    expect(r.handle().scan()).toEqual([]);

    swap(c, DEV, 'sell', 40_000n, 0.9, r.at(5));
    swap(c, OUT, 'sell', 90_000n, 2, r.at(6)); // an outsider: never an alert
    const events = r.handle().scan();
    expect(events).toHaveLength(1);
    const [a] = r.inbox(watcher.id);
    expect(a).toMatchObject({ kind: 'dev_sell', level: 'monitor', coin: c.token, wallet: DEV, symbol: { text: 'MEME' }, sizeUsd: 1.8, url: `/coin/${c.token}`, read: false,
      title: `Dev sold ${(40_000 / 150_000 * 100).toFixed(0)}% of their $MEME (0.9 HYPE)` });
    expect(a!.body).toContain('You watch this coin.');
    expect(r.inbox(holder.id)[0]!.body).toContain('Your wallet holds this coin.');
    expect(r.inbox(other.id)).toEqual([]);
    // The account's page lists it, with the rules it was judged by.
    const page = (await r.app.inject({ url: '/v1/dev-sell-alerts', headers: watcher.headers })).json();
    expect(page.settings).toEqual({ watched: true, bags: true });
    expect(page.recent).toHaveLength(1);
    expect(page.rules).toMatchObject({ minSupplyShare: 0.01, minPositionShare: 0.1, dangerSupplyShare: 0.05, cooldownSec: COOLDOWN_SEC, perHour: PER_HOUR });
  });

  it('lets an account turn each source off, and never alerts the seller’s own account', async () => {
    const r = await rig();
    const a = await r.signIn(), devKey = generatePrivateKey(), devAccount = await r.signIn(devKey);
    const c = r.track(launched(addr(0xee03), 'OWN', getAddress(devAccount.wallet)));
    await r.watch(a.headers, c.token); await r.watch(devAccount.headers, c.token);
    expect((await r.app.inject({ url: '/v1/dev-sell-alerts', headers: { host } })).statusCode).toBe(401);
    expect((await r.app.inject({ method: 'PUT', url: '/v1/dev-sell-alerts/settings', headers: a.headers, payload: { watched: 'yes' } })).statusCode).toBe(400);
    const off = await r.app.inject({ method: 'PUT', url: '/v1/dev-sell-alerts/settings', headers: a.headers, payload: { watched: false, bags: true } });
    expect(off.json()).toEqual({ watched: false, bags: true });
    swap(c, devAccount.wallet as Address, 'sell', 100_000n, 2, r.at(5));
    expect(r.handle().scan()).toHaveLength(1);
    expect(r.inbox(a.id)).toEqual([]);
    expect(r.inbox(devAccount.id)).toEqual([]);
    // Back on: the next event reaches it.
    await r.app.inject({ method: 'PUT', url: '/v1/dev-sell-alerts/settings', headers: a.headers, payload: { watched: true, bags: false } });
    swap(c, devAccount.wallet as Address, 'sell', 100_000n, 1, r.at(20));
    r.handle().scan();
    expect(r.inbox(a.id)).toHaveLength(1);
    expect(r.inbox(a.id)[0]!.title).toBe('Dev sold all of their $OWN (1 HYPE)');
  });

  it('adds up sniper sells into one alert, and limits alerts per coin and per hour', async () => {
    const r = await rig();
    const a = await r.signIn();
    const c = r.track(launched());
    await r.watch(a.headers, c.token);
    swap(c, S1, 'sell', 8_000n, 0.3, r.at(1)); r.handle().scan();
    expect(r.inbox(a.id)).toEqual([]);
    swap(c, S2, 'sell', 30_000n, 1.1, r.at(41)); r.handle().scan();
    expect(r.inbox(a.id).map(x => x.title)).toEqual(['2 sniper wallets sold 3.8% of supply in 1 minute']);
    // Within the cooldown another Monitor event on the same coin and group stays quiet, but growing to Danger alerts once.
    swap(c, B1, 'sell', 10_000n, 0.2, r.at(60)); r.handle().scan();
    expect(r.inbox(a.id)).toHaveLength(1);
    swap(c, L1, 'sell', 30_000n, 0.6, r.at(70)); swap(c, B2, 'sell', 10_000n, 0.2, r.at(71)); swap(c, B3, 'sell', 10_000n, 0.2, r.at(72));
    const before = r.inbox(a.id).length;
    r.handle().scan();
    expect(r.inbox(a.id).length).toBe(before); // L1 is only linked with traced funding: none in this store
    r.store.recordFunder({ wallet: L2, funder: DEV, fundedTs: NOW - 9000, fundedBlock: 1, tx: null }, NOW);
    swap(c, L2, 'sell', 60_000n, 1.2, r.at(80)); swap(c, S1, 'sell', 42_000n, 0.9, r.at(81));
    r.handle().scan();
    expect(r.inbox(a.id)).toHaveLength(2);
    const latest = r.inbox(a.id).at(-1)!;
    expect(latest.level).toBe('danger');
    expect(latest.title).toBe('A wallet tied to the dev sold 6% of supply');
    expect(latest.body).toBe('It sold everything it held, for 1.2 HYPE. You watch this coin. Check the coin before you trade.');
    // A dev event is its own group: it is not held back by the insiders' cooldown.
    swap(c, DEV, 'sell', 30_000n, 0.7, r.at(90)); r.handle().scan();
    expect(r.inbox(a.id).at(-1)!.title).toMatch(/^Dev sold 15% of their \$MEME/);

    // At most PER_HOUR alerts an hour per account, across coins.
    const many = Array.from({ length: PER_HOUR + 2 }, (_, i) => r.track(launched(addr(0xef00 + i), `C${i}`, addr(0xd100 + i))));
    for (const m of many) await r.watch(a.headers, m.token);
    r.handle().reload();
    const sent = r.inbox(a.id).length;
    many.forEach((m, i) => swap(m, addr(0xd100 + i), 'sell', 100_000n, 2, r.at(100 + i)));
    r.handle().scan();
    expect(r.inbox(a.id).length - sent).toBe(PER_HOUR - sent);
  });

  it('serves a coin’s dev and insider sells, newest first, without signing in', async () => {
    const r = await rig();
    const c = r.track(launched());
    r.store.recordFunder({ wallet: L1, funder: DEV, fundedTs: NOW - 9000, fundedBlock: 1, tx: null }, NOW);
    swap(c, DEV, 'sell', 40_000n, 0.9, r.at(5)); swap(c, L1, 'sell', 30_000n, 0.6, r.at(6));
    swap(c, OUT, 'sell', 90_000n, 2, r.at(7)); swap(c, S1, 'sell', 500n, 0.01, r.at(8)); // an outsider, and a crumb under 0.1%
    const res = await r.app.inject({ url: `/v2/coins/${c.token}/dev-sells`, headers: { host } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.rows.map((x: { wallet: string }) => x.wallet)).toEqual([L1, DEV]);
    expect(body.rows[0]).toMatchObject({ roles: ['linked'], soldShare: 0.03, ofPosition: 1, heldShare: 0, native: 0.6, usd: 1.2 });
    expect(body.dev).toEqual({ wallet: DEV, soldShare: 0.04, sells: 1 });
    expect(body.insiders).toMatchObject({ dev: 1, sniper: 2, bundle: 3 });
    expect(body.unavailable).toEqual([]);
    expect((await r.app.inject({ url: `/v2/coins/${addr(0x9999)}/dev-sells`, headers: { host } })).statusCode).toBe(404);
    expect((await r.app.inject({ url: '/v2/coins/nope/dev-sells', headers: { host } })).statusCode).toBe(400);
  });

  it('forgets an account’s settings when it erases its data', async () => {
    const r = await rig();
    const a = await r.signIn();
    await r.app.inject({ method: 'PUT', url: '/v1/dev-sell-alerts/settings', headers: a.headers, payload: { watched: false, bags: false } });
    expect((r.store.db.prepare('SELECT count(*) AS n FROM dev_sell_alerts_settings').get() as { n: number }).n).toBe(1);
    expect((await r.app.inject({ method: 'DELETE', url: '/v1/me/data', headers: { host, cookie: a.headers.cookie } })).statusCode).toBe(200);
    expect((r.store.db.prepare('SELECT count(*) AS n FROM dev_sell_alerts_settings').get() as { n: number }).n).toBe(0);
  });

  it('adds nothing while the flag is off', async () => {
    const store = new HistoryStore(':memory:'), accounts = new AccountStore(store.db);
    const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
    const tracker = new Tracker(rpc, registry);
    const app = buildServer(new Edge(tracker, rpc, registry, { latest: 2, get: async () => 2 }), { store, accounts });
    expect((await app.inject({ url: `/v2/coins/${addr(0xee01)}/dev-sells`, headers: { host } })).statusCode).toBe(404);
    expect((await app.inject({ url: '/v1/dev-sell-alerts', headers: { host } })).statusCode).toBe(404);
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'dev_sell_alerts_settings'").get()).toBeUndefined();
    expect(typeof dev_sell_alerts.register).toBe('function');
  });
});
