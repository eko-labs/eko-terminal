import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { loadRegistry } from '@eko/chain';
import { ScoreboardResponseSchema } from '@eko/shared';
import type { Address, Hex } from 'viem';
import { judge, probeCapturedInEarlyWindow, type Probed } from '../src/assess.js';
import { LONGXYZ_SNIPE_SEC, PONS_SNIPE_BUFFER_SEC, PONS_SNIPE_SEC, robinhoodChain } from '../src/chains/robinhood/index.js';
import { HistoryStore } from '../src/history.js';
import { HypeUsd } from '../src/hype.js';
import { buildServer } from '../src/server.js';
import { Edge, earlyEnded, refusalOf } from '../src/service.js';
import { Tracker, type CoinState, type Rpc } from '../src/tracker.js';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const T0 = 1_796_600_000;
const idleRpc: Rpc = { request: async () => '0x0' };
const rhRegistry = loadRegistry();
const rhChain = robinhoodChain(rhRegistry);

function makeCoin(overrides: Partial<CoinState> = {}): CoinState {
  return {
    token: A(1),
    launchpad: 'pons',
    launcher: A(2),
    creator: A(3),
    poolId: `0x${'11'.repeat(32)}` as Hex,
    manager: A(4),
    key: null,
    flipped: false,
    block: 1000,
    ts: T0,
    tx: `0x${'aa'.repeat(32)}` as Hex,
    name: 'Test',
    symbol: 'TST',
    decimals: 18,
    supply: 10n ** 27n,
    curve: {
      address: A(9),
      graduated: false,
      realQuoteReserve: 10n ** 18n,
      realTokenReserve: 7n * 10n ** 26n,
      threshold: 42n * 10n ** 17n,
    },
    graduated: false,
    graduatedTs: null,
    sqrtPriceX96: 0n,
    trades: [],
    flows: [],
    holders: new Map(),
    ...overrides,
  } as CoinState;
}

const snipeFailProbe = {
  method: 'sell-check-1' as const,
  venue: 'pons_curve' as const,
  routeId: `pons_curve:${A(9).toLowerCase()}`,
  block: '1003',
  sizeWei: '500000000000000000',
  status: 'sell_failed' as const,
  reason: 'returns_under_5pct' as const,
  spentWei: '500000000000000000',
  tokens: '1000000',
  returnedWei: '5000000000000000',
  quotedSellWei: '5000000000000000',
  exitCostPct: 99,
  revert: null,
  requests: 1,
};

const sellRevertedProbe = {
  ...snipeFailProbe,
  block: '1200',
  reason: 'sell_reverted' as const,
  returnedWei: '0',
  exitCostPct: 100,
  revert: '0x08c379a0' as Hex,
};

const sellableProbe = {
  ...snipeFailProbe,
  block: '1200',
  status: 'sellable' as const,
  reason: null,
  returnedWei: '475000000000000000',
  exitCostPct: 5,
};

describe('anti-snipe probe race & honeypot consistency', () => {
  it('never fires honeypot:danger from a stale Pons probe captured during anti-snipe after nowSec passes the window', () => {
    const coin = makeCoin({ launchpad: 'pons', ts: T0 });
    const earlyProbed: Probed = {
      block: 1003,
      at: new Date((T0 + 1) * 1000).toISOString(),
      name: 'Test',
      symbol: 'TST',
      key: null,
      config: null,
      currentBuyFeePips: null,
      probe: snipeFailProbe,
      probeUsd: 1000,
      tips: {},
      earlyUntil: T0 + PONS_SNIPE_SEC + PONS_SNIPE_BUFFER_SEC,
    };
    expect(probeCapturedInEarlyWindow(earlyProbed)).toBe(true);

    // Evaluate AFTER PONS_SNIPE_SEC has elapsed, before re-probe ran (the exact race condition).
    const a = judge(coin, earlyProbed, { chain: rhChain, hypeUsd: 2000, nowSec: T0 + 10, head: 1100 });
    expect(a.verdict.level).toBe('pending');
    expect(a.matches.some(m => m.id === 'honeypot')).toBe(false);
    expect(a.probe).toBeNull();
    expect(refusalOf(a)).toBeNull();

    // Once re-probed AFTER earlyUntil with a passing sell check, verdict flips cleanly to clear.
    const postProbed: Probed = {
      ...earlyProbed,
      block: 1200,
      at: new Date((T0 + 10) * 1000).toISOString(),
      probe: sellableProbe,
    };
    expect(probeCapturedInEarlyWindow(postProbed)).toBe(false);
    const a2 = judge(coin, postProbed, { chain: rhChain, hypeUsd: 2000, nowSec: T0 + 10, head: 1200 });
    expect(a2.verdict.level).toBe('clear');
    expect(a2.probe?.status).toBe('sellable');
  });

  it('keeps long.xyz (Doppler) coins pending during the 20s launch fee decay and only fires honeypot after a post-window failure', () => {
    const coin = makeCoin({ launchpad: 'longxyz', curve: undefined, ts: T0 });
    const earlyProbed: Probed = {
      block: 1010,
      at: new Date((T0 + 1) * 1000).toISOString(),
      name: 'LongTest',
      symbol: 'LNG',
      key: null,
      config: null,
      currentBuyFeePips: null,
      probe: { ...snipeFailProbe, venue: 'uniswap_v4', routeId: `uniswap_v4:${coin.poolId}`, exitCostPct: 99.1 },
      probeUsd: 1000,
      tips: {},
      earlyUntil: T0 + LONGXYZ_SNIPE_SEC,
    };

    // During window AND after window before re-probe: never fires honeypot.
    for (const nowSec of [T0 + 5, T0 + LONGXYZ_SNIPE_SEC + 5]) {
      const a = judge(coin, earlyProbed, { chain: rhChain, hypeUsd: 2000, nowSec, head: 1200 });
      expect(a.verdict.level).toBe('pending');
      expect(a.matches.some(m => m.id === 'honeypot')).toBe(false);
      expect(refusalOf(a)).toBeNull();
    }

    // Genuine post-window sell_reverted failure DOES fire honeypot:danger and produces a refusal.
    const postFail: Probed = {
      ...earlyProbed,
      block: 1300,
      at: new Date((T0 + LONGXYZ_SNIPE_SEC + 5) * 1000).toISOString(),
      probe: { ...sellRevertedProbe, venue: 'uniswap_v4', routeId: `uniswap_v4:${coin.poolId}` },
    };
    const aFail = judge(coin, postFail, { chain: rhChain, hypeUsd: 2000, nowSec: T0 + LONGXYZ_SNIPE_SEC + 6, head: 1300 });
    expect(aFail.verdict.level).toBe('danger');
    expect(aFail.matches.some(m => m.id === 'honeypot' && m.level === 'danger')).toBe(true);
    expect(refusalOf(aFail)).toMatchObject({ reason: 'sell_reverted', block: '1200' });
  });

  it('v6 migration purges pre-fix anti-snipe false positives while preserving genuine sell_reverted honeypots and other Danger rules', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'eko-v6-')), 'history.db');
    new HistoryStore(path).close();

    // Downgrade to v5 and inject 3 realistic historical rows:
    // A(1): Pons coin falsely stamped honeypot (returns_under_5pct) then cleared.
    // A(2): long.xyz coin falsely stamped honeypot (returns_under_5pct) + real fake_mcap:danger.
    // A(3): Genuine sell_reverted honeypot still at Danger.
    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA user_version=5;');
    const ins = raw.prepare(`
      INSERT INTO launches(token, launchpad, deployer, pool_id, created_block, created_ts, tx, name, symbol, supply, swaps, first_level, first_at, level, matches, source, refusal)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    ins.run(A(1).toLowerCase(), 'pons', A(99).toLowerCase(), null, 1000, T0, null, 'PonsOk', 'POK', '1000', 5,
      'danger', T0 + 3, 'clear', JSON.stringify([{ id: 'honeypot', level: 'danger' }]), 'live', JSON.stringify(snipeFailProbe));
    ins.run(A(2).toLowerCase(), 'longxyz', A(99).toLowerCase(), null, 1001, T0 + 1, null, 'LongFakeMcap', 'LFM', '1000', 5,
      'danger', T0 + 2, 'danger', JSON.stringify([{ id: 'honeypot', level: 'danger' }, { id: 'fake_mcap', level: 'danger' }]), 'live', JSON.stringify({ ...snipeFailProbe, venue: 'uniswap_v4' }));
    ins.run(A(3).toLowerCase(), 'unbranded', A(99).toLowerCase(), null, 1002, T0 + 2, null, 'RealHoney', 'HNY', '1000', 5,
      'danger', T0 + 30, 'danger', JSON.stringify([{ id: 'honeypot', level: 'danger' }]), 'live', JSON.stringify(sellRevertedProbe));
    raw.close();

    // Opening HistoryStore triggers v6 migration.
    const store = new HistoryStore(path);
    const r1 = store.launch(A(1))!;
    expect(r1.level).toBe('clear');
    expect(r1.matches.some(m => m.id === 'honeypot')).toBe(false);

    const r2 = store.launch(A(2))!;
    expect(r2.level).toBe('danger');
    expect(r2.matches).toEqual([{ id: 'fake_mcap', level: 'danger' }]);

    const r3 = store.launch(A(3))!;
    expect(r3.level).toBe('danger');
    expect(r3.matches).toEqual([{ id: 'honeypot', level: 'danger' }]);

    const app = buildServer(new Edge(new Tracker(idleRpc, rhChain), idleRpc, rhChain, new HypeUsd(async () => new Response('{}'))), { store });
    const sb = ScoreboardResponseSchema.parse((await app.inject({ url: '/v1/scoreboard?kind=honeypots_refused' })).json());
    expect(sb.counters.refused).toBe(1);
    expect(sb.rows.map(r => r.coin)).toEqual([A(3)]);

    const proof = (await app.inject({ url: '/v1/proof' })).json();
    expect(proof.totals.honeypotsRefused).toBe(1);
    expect(proof.totals.dangerFlagsTotal).toBe(2);
    expect(proof.recentRefusals.map((r: { coin: string }) => r.coin)).toEqual([A(3)]);
    expect(proof.recentDangerCatches.map((r: { coin: string }) => r.coin).sort()).toEqual([A(2), A(3)].sort());

    await app.close();
    store.close();
  });

  it('triggers re-probe via earlyEnded even when server clock skewed past earlyUntil while on-chain pons.antiSnipe was active', () => {
    const skewedProbe = {
      block: 1005,
      at: new Date((T0 + 6) * 1000).toISOString(), // server clock ahead of earlyUntil (T0 + 5)
      name: 'Skew',
      symbol: 'SKW',
      key: null,
      config: null,
      currentBuyFeePips: null,
      probe: snipeFailProbe,
      probeUsd: 1000,
      tips: {},
      earlyUntil: T0 + PONS_SNIPE_SEC + PONS_SNIPE_BUFFER_SEC,
      pons: { antiSnipe: { taxPct: 99, endsInSec: 2 } },
    } as unknown as Probed;
    expect(probeCapturedInEarlyWindow(skewedProbe)).toBe(true);
    // Not ready immediately at p.at + 1s (still inside endsInSec + 2s buffer).
    expect(earlyEnded(skewedProbe, (T0 + 7) * 1000)).toBe(false);
    // Triggers re-probe right after endsInSec + 2s (p.at + 4s = T0 + 10s), never stranded for 10 min.
    expect(earlyEnded(skewedProbe, (T0 + 10) * 1000)).toBe(true);
  });

  it('keeps scoreboard and /v1/proof counters identical to rows when a live coin clears honeypot while staying Danger for another rule', async () => {
    const store = new HistoryStore(':memory:');
    store.recordLaunch({ token: A(5), launchpad: 'unbranded', deployer: A(99), poolId: `0x${'22'.repeat(32)}` as Hex, createdBlock: 1000, createdTs: T0, tx: null, name: 'Mut', symbol: 'MUT', supply: '1000' });
    store.recordVerdict(A(5), 'danger', [{ id: 'honeypot', level: 'danger' }, { id: 'fake_mcap', level: 'danger' }], T0 + 30, 'live', {
      method: 'sell-check-1', routeId: `uniswap_v4:0x${'22'.repeat(32)}`, block: '1200', sizeWei: '500000000000000000',
      status: 'sell_failed', reason: 'sell_reverted', spentWei: '500000000000000000', returnedWei: '0', exitCostPct: 100, revert: '0x08c379a0',
    });
    const tracker = new Tracker(idleRpc, rhChain);
    const edge = new Edge(tracker, idleRpc, rhChain, new HypeUsd(async () => new Response('{}')));
    // Simulate live assessment where honeypot cleared (sellable now) while fake_mcap keeps level='danger'.
    const origAssessment = edge.assessment.bind(edge);
    edge.assessment = (token: string) => token.toLowerCase() === A(5).toLowerCase()
      ? ({ verdict: { level: 'danger', playbooks: [{ id: 'fake_mcap', level: 'danger' }] }, block: 1300 } as never)
      : origAssessment(token);

    const app = buildServer(edge, { store });
    const sb = ScoreboardResponseSchema.parse((await app.inject({ url: '/v1/scoreboard?kind=honeypots_refused' })).json());
    expect(sb.rows).toHaveLength(0);
    expect(sb.counters.refused).toBe(0);
    const proof = (await app.inject({ url: '/v1/proof' })).json();
    expect(proof.totals.honeypotsRefused).toBe(0);
    expect(proof.recentRefusals).toHaveLength(0);
    await app.close();
    store.close();
  });

  it('rate-limits bursts on /v1/proof and serves cached responses within the 15s TTL window (L-06)', async () => {
    const store = new HistoryStore(':memory:');
    const tracker = new Tracker(idleRpc, rhChain);
    const edge = new Edge(tracker, idleRpc, rhChain, new HypeUsd(async () => new Response('{}')));
    const app = buildServer(edge, { store });

    const first = await app.inject({ url: '/v1/proof', remoteAddress: '203.0.113.10' });
    expect(first.statusCode).toBe(200);
    const firstAsOf = first.json().asOf;

    // Immediate second call hits the 15s TTL cache (identical asOf timestamp).
    const second = await app.inject({ url: '/v1/proof', remoteAddress: '203.0.113.10' });
    expect(second.statusCode).toBe(200);
    expect(second.json().asOf).toBe(firstAsOf);

    // Exhaust the 60 req/min per-IP budget and confirm 429 rate_limited.
    let limited = 0;
    for (let i = 0; i < 65; i++) {
      const res = await app.inject({ url: '/v1/proof', remoteAddress: '203.0.113.10' });
      if (res.statusCode === 429) { limited++; break; }
    }
    expect(limited).toBe(1);

    await app.close();
    store.close();
  });
});
