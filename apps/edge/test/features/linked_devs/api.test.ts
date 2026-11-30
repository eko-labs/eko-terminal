import { describe, expect, it, vi } from 'vitest';
import { getAddress, keccak256, toHex, type Address } from 'viem';
import { loadElysiumRegistry } from '@eko/chain';
import { HistoryStore, HUB_FUNDEES, type Outcome } from '../../../src/history.js';
import { Tracker, type CoinState, type Rpc } from '../../../src/tracker.js';
import { Edge } from '../../../src/service.js';
import { HypeUsd } from '../../../src/hype.js';
import { buildServer } from '../../../src/server.js';
import { loadFeatures } from '../../../src/features/index.js';
import type { FunderTracer } from '../../../src/funders.js';
import feature, { CACHE_MS, PENDING_CACHE_MS } from '../../../src/features/linked_devs/index.js';
import { COINS_PER_DEV, LINKED_LIMIT, type LinkedDevs } from '../../../src/features/linked_devs/linked.js';

const registry = loadElysiumRegistry();
const idleRpc: Rpc = { request: async () => { throw new Error('no rpc'); } };
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const NOW = 1_794_500_000, DAY = 86_400;
const DEV = A(0xd0), FUNDER = A(0xf0), MATE = A(0xd1), PAID = A(0xd2), QUIET = A(0xd3), STRANGER = A(0xee);

function server(store?: HistoryStore, opts: { funders?: FunderTracer; live?: CoinState[]; clock?: { ms: number }; extra?: boolean } = {}) {
  const tracker = new Tracker(idleRpc, registry);
  for (const c of opts.live ?? []) tracker.coins.set(c.token.toLowerCase(), c);
  const clock = opts.clock ?? { ms: NOW * 1000 };
  const edge = new Edge(tracker, idleRpc, registry, new HypeUsd(async () => new Response('{}')), { now: () => clock.ms });
  return buildServer(edge, { ...(store ? { store } : {}), ...(opts.funders ? { funders: opts.funders } : {}),
    features: [{ flag: 'linked_devs', ...feature }, ...(opts.extra ? [devRoutes] : [])] });
}
const get = async (app: ReturnType<typeof server>, url: string, ip = '10.0.0.1') => app.inject({ url, remoteAddress: ip });
const linked = async (app: ReturnType<typeof server>, address: string) => (await get(app, `/v2/linked-devs/${address}`)).json() as LinkedDevs;
/** Stand-in for the separate dev profile's routes (another feature folder, which this one never imports). */
const devRoutes = { flag: 'dev_profile' as const, register: ({ app }: { app: ReturnType<typeof buildServer> }) => {
  app.get<{ Params: { address: string } }>('/v2/devs/:address', async (req) => ({ address: getAddress(req.params.address), available: true })); } };
const tracer = () => ({ want: vi.fn() }) as unknown as FunderTracer & { want: ReturnType<typeof vi.fn> };

let next = 0x100;
function launch(s: HistoryStore, deployer: Address, symbol: string, agoSec: number, end?: { h24?: Outcome; h1?: Outcome; first?: 'clear' | 'danger'; now?: 'monitor' | 'danger' }) {
  const token = A(next++);
  s.recordLaunch({ token, launchpad: 'montra', deployer, poolId: keccak256(token), createdBlock: 1000 + next, createdTs: NOW - agoSec, tx: keccak256(toHex(`launch-${token}`)), name: `${symbol} coin`, symbol, supply: '1' });
  if (end?.first) s.recordVerdict(token, end.first, [], NOW - agoSec + 5, 'live');
  if (end?.now) s.recordVerdict(token, end.now, [], NOW - agoSec + 600, 'live');
  if (end?.h1) s.recordOutcome(token, '1h', end.h1, NOW - agoSec + 3600, {});
  if (end?.h24) s.recordOutcome(token, '24h', end.h24, NOW - agoSec + DAY, {});
  return token;
}
const fund = (s: HistoryStore, wallet: Address, funder: Address | null) => s.recordFunder({ wallet, funder, fundedTs: funder ? NOW - 10 * DAY : null, fundedBlock: funder ? 1 : null, tx: null }, NOW);

/** DEV was paid by FUNDER (who launched a coin itself); MATE shares that funder; DEV paid PAID. QUIET is untraced. */
function seeded() {
  const s = new HistoryStore(':memory:');
  const devCoin = launch(s, DEV, 'OWN', 3600, { first: 'clear' });
  launch(s, FUNDER, 'SEED', 9 * DAY, { first: 'danger', h24: 'rugged' });
  launch(s, MATE, 'HONEY', 6 * DAY, { first: 'clear', now: 'danger', h24: 'honeypot' });
  launch(s, MATE, 'DUMPY', 5 * DAY, { first: 'clear', h1: 'dumped' });
  launch(s, MATE, 'CALM', 4 * DAY, { first: 'clear', h1: 'dumped', h24: 'survived' });
  launch(s, MATE, 'FRESH', 3600, { first: 'clear', h1: 'survived' });
  launch(s, PAID, 'LONE', 2 * DAY, { h24: 'survived' });
  launch(s, QUIET, 'HUSH', 2 * DAY);
  fund(s, DEV, FUNDER); fund(s, MATE, FUNDER); fund(s, PAID, DEV);
  return { s, devCoin };
}

describe('GET /v2/linked-devs/:address (linked_devs)', () => {
  it('loads only while its flag is on', async () => {
    expect((await loadFeatures(new Set(['linked_devs']))).map(f => f.flag)).toContain('linked_devs');
    expect((await loadFeatures(new Set(['arena']))).map(f => f.flag)).not.toContain('linked_devs');
    const off = buildServer(new Edge(new Tracker(idleRpc, registry), idleRpc, registry, new HypeUsd(async () => new Response('{}'))), { store: seeded().s });
    expect((await get(off, `/v2/linked-devs/${DEV}`)).statusCode).toBe(404);
    await off.close();
  });

  it('answers a clear empty record when the server keeps no history, and rejects bad addresses', async () => {
    const app = server();
    expect(await linked(app, DEV)).toMatchObject({ dev: DEV, available: false, linked: [], summary: { devs: 0, coins: 0 }, funding: { status: 'pending', queued: false } });
    expect((await get(app, `/v2/coins/${A(0x100)}/linked-devs`)).json()).toMatchObject({ dev: null, coin: A(0x100), available: false, linked: [] });
    expect((await get(app, '/v2/linked-devs/not-an-address')).statusCode).toBe(400);
    expect((await get(app, '/v2/coins/nope/linked-devs')).statusCode).toBe(400);
    await app.close();
  });

  it('links the funder, deployers with the same funder and deployers the dev paid, with their coins and outcomes', async () => {
    const app = server(seeded().s);
    const body = await linked(app, DEV.toLowerCase());
    expect(body).toMatchObject({ dev: DEV, available: true, devLaunches: 1, devIsHub: false, truncated: false,
      funding: { status: 'traced', funder: FUNDER, fundedAt: new Date((NOW - 10 * DAY) * 1000).toISOString(), queued: false } });
    // Most bad endings first.
    expect(body.linked.map(l => [l.address, l.ties])).toEqual([[MATE, ['same_funder']], [FUNDER, ['funded_this_dev']], [PAID, ['funded_by_this_dev']]]);
    const mate = body.linked[0]!;
    expect(mate).toMatchObject({ launches: 4, truncated: false, outcomes: { rugged: 0, honeypot: 1, dumped: 1, survived: 1, none: 1 } });
    // Newest first; a bad 1 h outcome stands until the 24 h one is in, which then replaces it; a good 1 h one is no outcome.
    expect(mate.coins.map(c => [c.symbol.text, c.outcome, c.outcomeHorizon])).toEqual([['FRESH', null, null], ['CALM', 'survived', '24h'], ['DUMPY', 'dumped', '1h'], ['HONEY', 'honeypot', '24h']]);
    expect(mate.coins.find(c => c.symbol.text === 'HONEY')).toMatchObject({ firstVerdict: 'clear', verdict: 'danger', launchpad: 'montra', name: { text: 'HONEY coin' } });
    expect(body.linked[2]!.coins[0]).toMatchObject({ firstVerdict: null, verdict: null, outcome: 'survived' });
    expect(body.summary).toEqual({ devs: 3, coins: 6, rugged: 1, honeypot: 1, dumped: 1, survived: 2, none: 1 });
    expect(body.linked.some(l => l.address === DEV || l.address === QUIET)).toBe(false);
    await app.close();
  });

  it('links from the other side too: the deployer that shares a funder sees the dev', async () => {
    const app = server(seeded().s);
    const body = await linked(app, MATE);
    expect(body.linked.map(l => [l.address, l.ties])).toEqual([[FUNDER, ['funded_this_dev']], [DEV, ['same_funder']]]);
    expect((await linked(app, PAID)).linked.map(l => [l.address, l.ties])).toEqual([[DEV, ['funded_this_dev']]]);
    await app.close();
  });

  it('ignores a hub funder and says so, keeping ties that do not go through it', async () => {
    const { s } = seeded();
    for (let i = 0; i < HUB_FUNDEES; i++) fund(s, A(0x9000 + i), FUNDER);
    const app = server(s);
    const body = await linked(app, DEV);
    expect(body.funding).toMatchObject({ status: 'hub', funder: FUNDER });
    expect(body.linked.map(l => [l.address, l.ties])).toEqual([[PAID, ['funded_by_this_dev']]]);
    // With the hub as its only tie, the answer is empty but still says the funder is a hub.
    const mate = await linked(app, MATE);
    expect(mate).toMatchObject({ funding: { status: 'hub', funder: FUNDER }, linked: [], summary: { devs: 0 } });
    await app.close();
  });

  it('links no fundees of a dev that is itself a hub', async () => {
    const { s } = seeded();
    for (let i = 0; i < HUB_FUNDEES; i++) fund(s, A(0x9000 + i), DEV);
    const body = await linked(server(s), DEV);
    expect(body.devIsHub).toBe(true);
    expect(body.linked.map(l => l.address)).toEqual([MATE, FUNDER]);
  });

  it('never calls an untraced dev unlinked: pending, and a trace queued in the lookup lane', async () => {
    const { s } = seeded(), funders = tracer();
    const app = server(s, { funders });
    const body = await linked(app, QUIET);
    expect(body).toMatchObject({ funding: { status: 'pending', funder: null, queued: true }, linked: [], devLaunches: 1 });
    expect(funders.want).toHaveBeenCalledWith([QUIET], 'lookup');
    // A wallet that launched nothing EKO knows is not traced; a traced dev is not traced again.
    expect((await linked(app, STRANGER)).funding).toMatchObject({ status: 'pending', queued: false });
    await linked(app, DEV);
    expect(funders.want).toHaveBeenCalledTimes(1);
    // Traced with no funder found reads `none`, not pending.
    fund(s, A(0xd4), null); launch(s, A(0xd4), 'BRIDGED', DAY);
    expect((await linked(app, A(0xd4))).funding.status).toBe('none');
    await app.close();
  });

  it('serves the coin page: the coin resolves to its deployer from the store, else from the live tracker', async () => {
    const { s, devCoin } = seeded();
    const live = { token: A(0x7777), creator: MATE, ts: NOW - 60, tx: keccak256(toHex('live')), trades: [], flows: [] } as unknown as CoinState;
    const app = server(s, { live: [live] });
    const body = (await get(app, `/v2/coins/${devCoin.toLowerCase()}/linked-devs`)).json() as LinkedDevs;
    expect(body).toMatchObject({ coin: devCoin, dev: DEV, summary: { devs: 3 } });
    expect(((await get(app, `/v2/coins/${A(0x7777)}/linked-devs`)).json() as LinkedDevs)).toMatchObject({ coin: A(0x7777), dev: MATE });
    expect(((await get(app, `/v2/coins/${A(0x7778)}/linked-devs`)).json() as LinkedDevs)).toMatchObject({ coin: A(0x7778), dev: null, available: true, linked: [] });
    await app.close();
  });

  it('caches answers per dev (briefly while the funder is untraced) and rate-limits each client', async () => {
    const { s } = seeded(), clock = { ms: NOW * 1000 };
    const app = server(s, { clock });
    expect((await linked(app, DEV)).summary.devs).toBe(3);
    fund(s, QUIET, DEV);
    expect((await linked(app, DEV)).summary.devs).toBe(3);
    clock.ms += CACHE_MS;
    expect((await linked(app, DEV)).summary.devs).toBe(4);
    // Pending answers expire sooner, so a finished trace shows soon.
    const fresh = A(0xd5); launch(s, fresh, 'NEW', 60);
    expect((await linked(app, fresh)).funding.status).toBe('pending');
    fund(s, fresh, FUNDER);
    clock.ms += PENDING_CACHE_MS;
    expect((await linked(app, fresh)).funding.status).toBe('traced');
    for (let i = 0; i < 60; i++) await get(app, `/v2/linked-devs/${DEV}`, '10.0.0.9');
    expect((await get(app, `/v2/linked-devs/${DEV}`, '10.0.0.9')).statusCode).toBe(429);
    expect((await get(app, `/v2/coins/${DEV}/linked-devs`, '10.0.0.9')).statusCode).toBe(429);
    expect((await get(app, `/v2/linked-devs/${DEV}`, '10.0.0.10')).statusCode).toBe(200);
    await app.close();
  });

  it('caps each deployer\'s coin list, counting every launch; the hub rule keeps the linked list short', async () => {
    const s = new HistoryStore(':memory:');
    launch(s, DEV, 'OWN', 60); fund(s, DEV, FUNDER);
    // A funder that paid HUB_FUNDEES wallets is a hub, so a funder's linked deployers stay under LINKED_LIMIT.
    expect(2 * HUB_FUNDEES).toBeLessThanOrEqual(LINKED_LIMIT);
    const mates = HUB_FUNDEES - 2;
    for (let i = 0; i < mates; i++) { const d = A(0x3000 + i); fund(s, d, FUNDER); launch(s, d, `C${i}`, DAY); }
    for (let i = 0; i < COINS_PER_DEV + 2; i++) launch(s, A(0x3000), `M${i}`, 2 * DAY + i, { h24: 'rugged' });
    const body = await linked(server(s), DEV);
    expect(body).toMatchObject({ truncated: false, funding: { status: 'traced' } });
    expect(body.linked).toHaveLength(mates);
    expect(body.linked[0]).toMatchObject({ address: A(0x3000), launches: COINS_PER_DEV + 3, truncated: true, outcomes: { rugged: COINS_PER_DEV + 2, none: 1 } });
    expect(body.linked[0]!.coins).toHaveLength(COINS_PER_DEV);
    expect(body.summary).toMatchObject({ devs: mates, coins: COINS_PER_DEV + 2 + mates, rugged: COINS_PER_DEV + 2 });
  });

  it('sits beside the dev profile\'s routes without clashing', async () => {
    const app = server(seeded().s, { extra: true });
    expect((await get(app, `/v2/devs/${DEV}`)).json()).toMatchObject({ address: DEV, available: true });
    expect((await linked(app, DEV)).summary.devs).toBe(3);
    await app.close();
  });
});
