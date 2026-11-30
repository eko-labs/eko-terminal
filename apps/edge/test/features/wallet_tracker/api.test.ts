import { describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { getAddress, type Address, type Hex } from 'viem';
import { loadElysiumRegistry } from '@eko/chain';
import { ELYSIUM_CHAIN_ID } from '@eko/shared';
import { toUntrusted } from '@eko/untrusted';
import { AccountStore } from '../../../src/accounts.js';
import { AlertInbox } from '../../../src/alerts.js';
import { HistoryStore } from '../../../src/history.js';
import { Tracker, type CoinState, type Rpc } from '../../../src/tracker.js';
import { Edge } from '../../../src/service.js';
import { buildServer } from '../../../src/server.js';
import type { Assessment } from '../../../src/assess.js';
import type { FeatureContext } from '../../../src/features/index.js';
import wallet_tracker, { MAX_ANONYMOUS, MAX_PER_ACCOUNT, setup } from '../../../src/features/wallet_tracker/index.js';
import { WalletTradeIndex } from '../../../src/features/wallet_tracker/trades.js';

const registry = loadElysiumRegistry();
const host = 'eko.test', json = { host, 'content-type': 'application/json' };
const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const MANAGER = addr(0xaa01), LAUNCHER = addr(0xaa02), ROUTER = addr(0xaa03);
const WHALE = addr(0xbb01), OTHER = addr(0xbb02);
const NOW = 1_800_000_000;

/** A coin as the tracker holds it, with only what the wallet tracker reads. */
function coinState(token: Address, symbol: string): CoinState {
  return { token, symbol, name: symbol, manager: MANAGER, launcher: LAUNCHER, trades: [], flows: [], ts: NOW - 3600, block: 1, graduated: false } as unknown as CoinState;
}
let txn = 0;
/** A swap through a router: the pool pays the router, the router pays the wallet (a buy), or the reverse (a sell). */
function trade(coin: CoinState, wallet: Address, side: 'buy' | 'sell', hype: number, ts: number) {
  const tx = `0x${(++txn).toString(16).padStart(64, '0')}` as Hex, block = ts - NOW + 10_000, value = 1000n;
  coin.trades.push({ ts, block, tx, sender: ROUTER, side, hype, tokens: 1000, priceHype: hype / 1000 });
  const legs = side === 'buy' ? [[MANAGER, ROUTER], [ROUTER, wallet]] : [[wallet, ROUTER], [ROUTER, MANAGER]];
  for (const [from, to] of legs) coin.flows.push({ tx, block, ts, from: from!.toLowerCase(), to: to!.toLowerCase(), value });
  return tx;
}

async function rig() {
  const store = new HistoryStore(':memory:'), accounts = new AccountStore(store.db), alerts = new AlertInbox();
  const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
  const tracker = new Tracker(rpc, registry);
  const edge = new Edge(tracker, rpc, registry, { latest: 2, get: async () => 2 });
  let clock = NOW;
  let handle!: ReturnType<typeof setup>;
  const app = buildServer(edge, { store, accounts, alerts, features: [{ flag: 'wallet_tracker', register: (ctx: FeatureContext) => { handle = setup(ctx, { now: () => clock }); } }] });
  const signIn = async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const n = (await app.inject({ method: 'POST', url: '/v1/auth/siwe/nonce', headers: { host } })).json();
    const message = createSiweMessage({ domain: n.domain, address: wallet.address, statement: 'Sign in to EKO.', uri: n.uri, version: '1', chainId: ELYSIUM_CHAIN_ID, nonce: n.nonce,
      issuedAt: new Date(n.issuedAt), expirationTime: new Date(n.expirationTime) });
    const res = await app.inject({ method: 'POST', url: '/v1/auth/siwe/verify', headers: json, payload: { message, signature: await wallet.signMessage({ message }) } });
    expect(res.statusCode).toBe(200);
    return { ...json, cookie: String(res.headers['set-cookie']).split(';')[0]! };
  };
  const coin = (token: Address, symbol: string) => { const c = coinState(token, symbol); tracker.coins.set(token.toLowerCase(), c); return c; };
  return { app, store, alerts, edge, signIn, coin, handle: () => handle, tick: (sec: number) => { clock += sec; return clock; } };
}

describe('wallet tracker API', () => {
  it('keeps each account to its own list, within the limit, with nicknames as untrusted text', async () => {
    const { app, signIn } = await rig();
    const a = await signIn(), b = await signIn();
    expect((await app.inject({ url: '/v1/tracked-wallets', headers: { host } })).statusCode).toBe(401);

    const add = (headers: Record<string, string>, wallet: string, nickname = '', alerts = false) => app.inject({ method: 'POST', url: '/v1/tracked-wallets', headers, payload: { wallet, nickname, alerts } });
    const first = await add(a, WHALE.toLowerCase(), '  <b>Big\u0007 ‮wallet</b>  ');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ wallet: WHALE, alerts: false, nickname: toUntrusted('<b>Big wallet</b>', 32) });
    expect(first.json().nickname.text).not.toMatch(/[<>\u0007\u202E]/);
    expect((await add(a, 'not-an-address')).statusCode).toBe(400);
    expect((await add(a, OTHER, 'x'.repeat(33))).statusCode).toBe(400);
    // Cross-site writes are refused like every account write.
    expect((await app.inject({ method: 'POST', url: '/v1/tracked-wallets', headers: { ...a, origin: 'https://evil.example' }, payload: { wallet: OTHER } })).statusCode).toBe(403);

    for (let i = 1; i < MAX_PER_ACCOUNT; i++) expect((await add(a, addr(0xc000 + i))).statusCode).toBe(200);
    const over = await add(a, addr(0xd000));
    expect(over.statusCode).toBe(400);
    expect(over.json().error).toBe('limit_reached');
    // At the limit a wallet already on the list can still be renamed.
    expect((await add(a, WHALE, 'Renamed', true)).json()).toMatchObject({ nickname: { text: 'Renamed' }, alerts: true });
    const listed = (await app.inject({ url: '/v1/tracked-wallets', headers: a })).json();
    expect(listed.items).toHaveLength(MAX_PER_ACCOUNT);
    expect(listed.limit).toBe(MAX_PER_ACCOUNT);

    // The other account sees nothing of it and cannot remove it.
    expect((await app.inject({ url: '/v1/tracked-wallets', headers: b })).json().items).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `/v1/tracked-wallets/${WHALE}`, headers: { host, cookie: b.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/tracked-wallets', headers: a })).json().items.some((i: { wallet: string }) => i.wallet === WHALE)).toBe(true);
    // Its own list is independent and has its own limit.
    expect((await add(b, WHALE, 'Mine')).json().nickname.text).toBe('Mine');
    expect((await app.inject({ method: 'DELETE', url: `/v1/tracked-wallets/${WHALE}`, headers: { host, cookie: a.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/tracked-wallets', headers: a })).json().items).toHaveLength(MAX_PER_ACCOUNT - 1);
    expect((await app.inject({ url: '/v1/tracked-wallets', headers: b })).json().items).toHaveLength(1);
  });

  it('feeds what tracked wallets buy and sell, with size, time and the current verdict, per account', async () => {
    const { app, signIn, coin, handle, edge } = await rig();
    const a = await signIn(), b = await signIn();
    const meme = coin(addr(0xee01), 'MEME'), other = coin(addr(0xee02), '<img src=x>');
    const buyTx = trade(meme, WHALE, 'buy', 1.5, NOW - 120);
    trade(other, WHALE, 'sell', 0.25, NOW - 60);
    trade(meme, OTHER, 'buy', 9, NOW - 30);
    vi.spyOn(edge, 'assessment').mockImplementation((t) => t.toLowerCase() === meme.token.toLowerCase() ? { verdict: { level: 'danger' } } as unknown as Assessment : undefined);
    await app.inject({ method: 'POST', url: '/v1/tracked-wallets', headers: a, payload: { wallet: WHALE, nickname: 'Whale' } });
    expect(handle().scan()).toBe(3);

    const rows = (await app.inject({ url: '/v1/tracked-wallets/feed', headers: a })).json().rows;
    expect(rows).toEqual([
      expect.objectContaining({ wallet: WHALE, nickname: expect.objectContaining({ text: 'Whale' }), coin: other.token, side: 'sell', native: 0.25, usd: 0.5, ts: NOW - 60, verdict: 'pending',
        symbol: toUntrusted('<img src=x>', 16) }),
      expect.objectContaining({ wallet: WHALE, coin: meme.token, side: 'buy', usd: 3, ts: NOW - 120, tx: buyTx, verdict: 'danger' }),
    ]);
    // Another account that tracks nothing sees nothing; a router or the pool never shows up as a trader.
    expect((await app.inject({ url: '/v1/tracked-wallets/feed', headers: b })).json().rows).toEqual([]);
    expect(rows.every((r: { wallet: string }) => r.wallet !== ROUTER && r.wallet !== MANAGER)).toBe(true);
    // A second scan with nothing new indexes nothing; new trades are picked up incrementally.
    expect(handle().scan()).toBe(0);
    trade(meme, WHALE, 'sell', 1, NOW - 10);
    expect(handle().scan()).toBe(1);
    expect((await app.inject({ url: '/v1/tracked-wallets/feed', headers: a })).json().rows[0]).toMatchObject({ side: 'sell', coin: meme.token });
  });

  it('lets signed-out visitors read the feed of up to three addresses, without nicknames', async () => {
    const { app, coin, handle } = await rig();
    const meme = coin(addr(0xee01), 'MEME');
    trade(meme, WHALE, 'buy', 1, NOW - 5);
    handle().scan();
    const res = await app.inject({ url: `/v1/tracked-wallets/feed?wallets=${WHALE},${OTHER}`, headers: { host } });
    expect(res.statusCode).toBe(200);
    expect(res.json().rows).toHaveLength(1);
    expect(res.json().rows[0].nickname).toBeUndefined();
    const four = Array.from({ length: MAX_ANONYMOUS + 1 }, (_, i) => addr(0xf000 + i)).join(',');
    expect((await app.inject({ url: `/v1/tracked-wallets/feed?wallets=${four}`, headers: { host } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/v1/tracked-wallets/feed?wallets=0x123', headers: { host } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/v1/tracked-wallets/feed', headers: { host } })).statusCode).toBe(401);
  });

  it('alerts an account in-site when a wallet it asked about buys, once per coin per cooldown, never for sells or other accounts', async () => {
    const { app, signIn, coin, handle, alerts, tick } = await rig();
    const a = await signIn(), b = await signIn();
    const meme = coin(addr(0xee01), 'MEME');
    await app.inject({ method: 'POST', url: '/v1/tracked-wallets', headers: a, payload: { wallet: WHALE, nickname: 'Whale', alerts: true } });
    await app.inject({ method: 'POST', url: '/v1/tracked-wallets', headers: b, payload: { wallet: WHALE, nickname: 'No alerts' } });
    // A trade from before the edge started never alerts (a restart replays the last hour).
    trade(meme, WHALE, 'buy', 1, NOW - 30);
    handle().scan();
    expect((await app.inject({ url: '/v1/alerts?after=0', headers: a })).json().rows).toEqual([]);

    let now = tick(5);
    trade(meme, WHALE, 'buy', 2, now);
    trade(meme, WHALE, 'sell', 2, now);
    handle().scan();
    const page = (await app.inject({ url: '/v1/alerts?after=0', headers: a })).json();
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({ kind: 'wallet_trade', coin: meme.token, wallet: WHALE, sizeUsd: 4, title: 'Tracked wallet Whale bought', url: `/coin/${meme.token}`, read: false });
    expect(page.rows[0].body).not.toMatch(/smart money|will|guarantee/i);
    expect(page.seq).toBeGreaterThan(0);
    expect((await app.inject({ url: `/v1/alerts?after=${page.seq}`, headers: a })).json().rows).toEqual([]);
    expect((await app.inject({ url: '/v1/alerts?after=0', headers: b })).json().rows).toEqual([]);

    // Within the cooldown the same coin does not alert again; after it, it does.
    now = tick(60); trade(meme, WHALE, 'buy', 1, now); handle().scan();
    expect(alerts.page((await whoAmI(app, a))).rows).toHaveLength(1);
    now = tick(600); trade(meme, WHALE, 'buy', 1, now); handle().scan();
    expect(alerts.page((await whoAmI(app, a))).rows).toHaveLength(2);
  });

  it('forgets an account’s wallets when it erases its data', async () => {
    const { app, signIn, store } = await rig();
    const a = await signIn();
    await app.inject({ method: 'POST', url: '/v1/tracked-wallets', headers: a, payload: { wallet: WHALE } });
    expect((store.db.prepare('SELECT count(*) AS n FROM wallet_tracker_wallets').get() as { n: number }).n).toBe(1);
    expect((await app.inject({ method: 'DELETE', url: '/v1/me/data', headers: { host, cookie: a.cookie } })).statusCode).toBe(200);
    expect((store.db.prepare('SELECT count(*) AS n FROM wallet_tracker_wallets').get() as { n: number }).n).toBe(0);
  });

  it('adds nothing while the flag is off', async () => {
    const store = new HistoryStore(':memory:'), accounts = new AccountStore(store.db);
    const rpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
    const tracker = new Tracker(rpc, registry);
    const app = buildServer(new Edge(tracker, rpc, registry, { latest: 2, get: async () => 2 }), { store, accounts });
    expect((await app.inject({ url: '/v1/tracked-wallets/feed?wallets=' + WHALE, headers: { host } })).statusCode).toBe(404);
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'wallet_tracker_wallets'").get()).toBeUndefined();
    expect(typeof wallet_tracker.register).toBe('function');
  });
});

async function whoAmI(app: Awaited<ReturnType<typeof rig>>['app'], headers: Record<string, string>): Promise<string> {
  const me = (await app.inject({ url: '/v1/me', headers })).json();
  return me.account.id;
}

describe('wallet trade index', () => {
  const coinOf = (n: number) => coinState(addr(0xee00 + n), `C${n}`);
  it('keeps at most perWallet trades per wallet and a shared budget for wallets nobody tracks', () => {
    const index = new WalletTradeIndex({ perWallet: 3, budget: 5 }), c = coinOf(1);
    for (let i = 0; i < 5; i++) trade(c, WHALE, 'buy', 1, NOW - 100 + i);
    index.scan([c], NOW);
    expect(index.recent([WHALE])).toHaveLength(3);
    expect(index.recent([WHALE])[0]!.ts).toBe(NOW - 96);
    for (let w = 0; w < 4; w++) trade(c, addr(0x1000 + w), 'buy', 1, NOW - 50 + w);
    index.scan([c], NOW);
    expect(index.size).toBeLessThanOrEqual(5);
    // The least recently active wallet went first.
    expect(index.recent([WHALE])).toEqual([]);
  });
  it('never drops a pinned (tracked) wallet for the budget, and drops trades past the memory window', () => {
    const index = new WalletTradeIndex({ perWallet: 2, budget: 2, maxAgeSec: 1000 }), c = coinOf(2);
    index.pin([WHALE]);
    trade(c, WHALE, 'buy', 1, NOW - 10);
    for (let w = 0; w < 6; w++) trade(c, addr(0x2000 + w), 'buy', 1, NOW - 5 + w);
    index.scan([c], NOW);
    expect(index.recent([WHALE])).toHaveLength(1);
    expect(index.wallets).toBeLessThanOrEqual(3);
    index.scan([c], NOW + 2000);
    expect(index.size).toBe(0);
  });
  it('skips trades whose wallet cannot be told from the transfers', () => {
    const index = new WalletTradeIndex(), c = coinOf(3);
    c.trades.push({ ts: NOW, block: 5, tx: `0x${'9'.repeat(64)}` as Hex, sender: ROUTER, side: 'buy', hype: 1, tokens: 1, priceHype: 1 });
    expect(index.scan([c], NOW)).toBe(0);
  });
});
