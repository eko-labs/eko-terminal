import { describe, expect, it } from 'vitest';
import { getAddress, keccak256, toHex, type Address } from 'viem';
import { loadElysiumRegistry } from '@eko/chain';
import { HistoryStore, HUB_FUNDEES } from '../../../src/history.js';
import { Tracker, type CoinState, type Rpc } from '../../../src/tracker.js';
import { Edge } from '../../../src/service.js';
import { HypeUsd } from '../../../src/hype.js';
import { buildServer } from '../../../src/server.js';
import { loadFeatures } from '../../../src/features/index.js';
import feature from '../../../src/features/dev_profile/index.js';
import type { DevProfile } from '../../../src/features/dev_profile/profile.js';

const registry = loadElysiumRegistry();
const idleRpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const NOW = 1_794_500_000, DAY = 86_400;
const DEV = A(0xd0), FUNDER = A(0xf0), GRAND = A(0xf1), MATE = A(0xd1), PAID = A(0xd2);

function server(store?: HistoryStore, live: CoinState[] = []) {
  const tracker = new Tracker(idleRpc, registry);
  for (const c of live) tracker.coins.set(c.token.toLowerCase(), c);
  const edge = new Edge(tracker, idleRpc, registry, new HypeUsd(async () => new Response('{}')), { now: () => NOW * 1000 });
  return buildServer(edge, { ...(store ? { store } : {}), features: [{ flag: 'dev_profile', ...feature }] });
}
const get = async (app: ReturnType<typeof server>, address: string, ip = '10.0.0.1') => app.inject({ url: `/v2/devs/${address}`, remoteAddress: ip });

function seeded() {
  const s = new HistoryStore(':memory:');
  const L = (token: Address, deployer: Address, ts: number, symbol: string, swaps: number | null = 20) => {
    s.recordLaunch({ token, launchpad: 'montra', deployer, poolId: keccak256(token), createdBlock: ts - 1_700_000_000, createdTs: ts, tx: keccak256(toHex(`launch-${token}`)), name: `${symbol} coin`, symbol, supply: '1' });
    if (swaps !== null) s.setSwaps(token, swaps);
  };
  // DEV: five launches, oldest first.
  L(A(1), DEV, NOW - 5 * DAY, 'HONEY'); s.recordVerdict(A(1), 'danger', [{ id: 'honeypot', level: 'danger' }], NOW - 5 * DAY + 5, 'live'); s.recordOutcome(A(1), '24h', 'honeypot', NOW - 4 * DAY, {});
  L(A(2), DEV, NOW - 4 * DAY, 'DUMP'); s.recordVerdict(A(2), 'clear', [], NOW - 4 * DAY + 5, 'live');
  s.recordVerdict(A(2), 'monitor', [{ id: 'dev_dump', level: 'danger' }], NOW - 4 * DAY + 600, 'live'); s.recordOutcome(A(2), '24h', 'dumped', NOW - 3 * DAY, {});
  L(A(3), DEV, NOW - 3 * DAY, 'CALM'); s.recordVerdict(A(3), 'clear', [], NOW - 3 * DAY + 5, 'replay'); s.recordOutcome(A(3), '24h', 'survived', NOW - 2 * DAY, {});
  L(A(4), DEV, NOW - 2 * DAY, 'QUIET', 1);
  L(A(5), DEV, NOW - 3600, 'LIVE'); s.recordVerdict(A(5), 'monitor', [{ id: 'run_up', level: 'monitor' }], NOW - 3500, 'live');
  // The crew: MATE shares DEV's funder; DEV paid PAID; FUNDER was itself paid by GRAND.
  L(A(10), MATE, NOW - 6 * DAY, 'M1'); L(A(11), MATE, NOW - 6 * DAY + 60, 'M2');
  L(A(20), PAID, NOW - 6 * DAY, 'P1');
  L(A(30), FUNDER, NOW - 9 * DAY, 'F1');
  s.recordFunder({ wallet: DEV, funder: FUNDER, fundedTs: NOW - 10 * DAY, fundedBlock: 1, tx: '0xab' }, NOW);
  s.recordFunder({ wallet: MATE, funder: FUNDER, fundedTs: NOW - 10 * DAY, fundedBlock: 1, tx: null }, NOW);
  s.recordFunder({ wallet: PAID, funder: DEV, fundedTs: NOW - 7 * DAY, fundedBlock: 1, tx: null }, NOW);
  s.recordFunder({ wallet: FUNDER, funder: GRAND, fundedTs: NOW - 11 * DAY, fundedBlock: 1, tx: null }, NOW);
  return s;
}
const liveCoin = (token: Address, tradeAgoSec: number) => ({ token, ts: NOW - 3600, tx: keccak256(toHex(`launch-${token}`)),
  trades: [{ ts: NOW - tradeAgoSec, tx: keccak256(toHex(`trade-${token}`)) }], flows: [] }) as unknown as CoinState;

describe('GET /v2/devs/:address (dev_profile)', () => {
  it('answers an empty profile for a wallet with no recorded launches', async () => {
    const app = server(new HistoryStore(':memory:'));
    const body = (await get(app, A(0xee).toLowerCase())).json() as DevProfile;
    expect(body).toMatchObject({ address: A(0xee), available: true, launches: [], crew: [], truncated: false, funding: { status: 'pending', funders: [] } });
    expect(body.summary).toEqual({ launches: 0, danger: 0, stillTrading: 0, ended: { unsellable: 0, collapsed: 0, dev_dumped: 0, survived: 0, no_trades: 0, pending: 0 } });
    await app.close();
  });

  it('says so when the server keeps no history, and rejects bad addresses', async () => {
    const app = server();
    expect((await get(app, DEV)).json()).toMatchObject({ address: DEV, available: false, launches: [] });
    expect((await get(app, 'not-an-address')).statusCode).toBe(400);
    await app.close();
  });

  it('lists launches newest first with first and strongest verdicts and measured endings', async () => {
    const app = server(seeded(), [liveCoin(A(5), 120)]);
    const body = (await get(app, DEV)).json() as DevProfile;
    expect(body.launches.map(l => [l.symbol.text, l.ended])).toEqual([
      ['LIVE', 'still_trading'], ['QUIET', 'no_trades'], ['CALM', 'survived'], ['DUMP', 'dev_dumped'], ['HONEY', 'unsellable']]);
    const dump = body.launches.find(l => l.symbol.text === 'DUMP')!;
    expect(dump).toMatchObject({ firstVerdict: 'clear', strongestVerdict: 'danger', launchpad: 'montra', source: 'live', endedAt: new Date((NOW - 3 * DAY) * 1000).toISOString() });
    expect(dump.flags).toEqual([{ id: 'dev_dump', level: 'danger' }]);
    expect(body.launches.find(l => l.symbol.text === 'QUIET')).toMatchObject({ firstVerdict: null, strongestVerdict: null, endedAt: null });
    expect(body.summary).toEqual({ launches: 5, danger: 2, stillTrading: 1, ended: { unsellable: 1, collapsed: 0, dev_dumped: 1, survived: 1, no_trades: 1, pending: 0 } });
    await app.close();
  });

  it('never calls a launch still trading without a trade in the last hour, and leaves a young one pending', async () => {
    const app = server(seeded(), [liveCoin(A(5), 2 * 3600)]);
    const body = (await get(app, DEV)).json() as DevProfile;
    expect(body.launches[0]).toMatchObject({ symbol: { text: 'LIVE' }, ended: 'pending' });
    expect(body.summary.stillTrading).toBe(0);
    await app.close();
  });

  it('shows the funders and the crew with their own launch counts', async () => {
    const app = server(seeded());
    const body = (await get(app, DEV)).json() as DevProfile;
    expect(body.funding.status).toBe('traced');
    expect(body.funding.funders).toEqual([
      { address: FUNDER, launches: 1, fundedAt: new Date((NOW - 10 * DAY) * 1000).toISOString(), tx: '0xab', hub: false },
      // fundedAt: when this funder paid the wallet before it in the chain (GRAND paid FUNDER).
      { address: GRAND, launches: 0, fundedAt: new Date((NOW - 11 * DAY) * 1000).toISOString(), tx: null, hub: false }]);
    expect(body.crew).toEqual([{ address: MATE, launches: 2, relation: 'same_funder' }, { address: PAID, launches: 1, relation: 'funded_by_this' }]);
    await app.close();
  });

  it('stops at a hub funder and links no crew through it', async () => {
    const s = seeded();
    for (let i = 0; i < HUB_FUNDEES; i++) s.recordFunder({ wallet: A(0x1000 + i), funder: FUNDER, fundedTs: 1, fundedBlock: 1, tx: null }, NOW);
    const app = server(s);
    const body = (await get(app, DEV)).json() as DevProfile;
    expect(body.funding.funders).toMatchObject([{ address: FUNDER, hub: true }]);
    expect(body.crew.map(c => c.relation)).toEqual(['funded_by_this']);
    await app.close();
  });

  it('counts every launch in the summary when the list is cut', async () => {
    const s = new HistoryStore(':memory:');
    for (let i = 0; i < 205; i++) s.recordLaunch({ token: A(0x5000 + i), launchpad: 'montra', deployer: DEV, poolId: null, createdBlock: i, createdTs: NOW - 2 * DAY - i, tx: null, name: null, symbol: null, supply: null });
    s.recordOutcome(A(0x5000 + 204), '24h', 'rugged', NOW - DAY, {});
    const app = server(s);
    const body = (await get(app, DEV)).json() as DevProfile;
    expect(body.launches).toHaveLength(200);
    expect(body).toMatchObject({ truncated: true, summary: { launches: 205, ended: { collapsed: 1, pending: 204 } } });
    await app.close();
  });

  it('is rate-limited per client like the other public reads', async () => {
    const app = server(new HistoryStore(':memory:'));
    for (let i = 0; i < 60; i++) expect((await get(app, DEV, '10.0.0.9')).statusCode).toBe(200);
    expect((await get(app, DEV, '10.0.0.9')).statusCode).toBe(429);
    expect((await get(app, DEV, '10.0.0.10')).statusCode).toBe(200);
    await app.close();
  });

  it('is not served while the flag is off', async () => {
    expect(await loadFeatures(new Set())).toEqual([]);
    expect((await loadFeatures(new Set(['dev_profile']))).map(f => f.flag)).toEqual(['dev_profile']);
    const tracker = new Tracker(idleRpc, registry);
    const app = buildServer(new Edge(tracker, idleRpc, registry, new HypeUsd(async () => new Response('{}'))), { store: seeded(), features: await loadFeatures(new Set()) });
    expect((await app.inject(`/v2/devs/${DEV}`)).statusCode).toBe(404);
    await app.close();
  });
});
