import { describe, expect, it } from 'vitest';
import { createRadarRows } from '../mocks/demo/radar';
import { activityHot, displayHeat, heatOf, HOT, HOT_BY_CHAIN, marking, markClass } from './heat';
const coin = (change1hPct: number, score: number, agents: number) => { const c = createRadarRows()[0]; return { ...c, verdict: 'clear' as const, change1hPct, flow: { ...c.flow, agentPct: agents }, ekoScore: { ...c.ekoScore!, missing: undefined, parts: { ...c.ekoScore!.parts, momentum: score } } }; };
describe('prototype heat and dither thresholds', () => {
  it.each([[3,60,25,'shimmer',1], [0,70,30,'shimmer',2], [10,70,40,'shimmer',3]] as const)('marks %s%%, momentum %s, agents %s', (move, signal, flow, kind, level) => expect(marking(coin(move,signal,flow))).toEqual({ kind, level }));
  it('checks exact boundaries and pending precedence', () => {
    expect(marking(coin(2.9,60,25))).toBeNull(); expect(marking(coin(3,59,25))).toBeNull(); expect(marking(coin(3,60,24.9))).toBeNull();
    expect(marking(coin(-8,65,10))).toBeNull(); expect(heatOf(coin(-2,61,20))).toBe('fading'); expect(heatOf(coin(-2,62,20))).toBe('normal');
    expect(heatOf(coin(0,70,30))).toBe('hot'); expect(heatOf(coin(0,69,30))).toBe('normal');
    expect(marking(coin(10,90,80), {pending:true})).toBeNull(); expect(heatOf(coin(10,90,80), {pending:true})).toBe('scanning');
  });
  it('Danger wins over activity and carries red flags', () => {
    const c = { ...coin(30,90,80), verdict:'danger' as const, exitCost1kPct:74.9, topPlaybook:undefined };
    expect(heatOf(c)).toBe('avoid'); expect(marking(c)).toEqual({kind:'ember',level:2});
    for (const red of [{...c,exitCost1kPct:75},{...c,topPlaybook:'honeypot' as const}]) expect(marking(red)).toEqual({kind:'ember',level:3});
    expect(marking(c,{redFlag:true})).toEqual({kind:'ember',level:3});
  });
  it('applies remaining predicates without inventing optional readings', () => {
    for (const [move, agents, expected] of [[3,25,'mk-shimmer-1'],[0,30,'mk-shimmer-2'],[10,40,'mk-shimmer-3'],[-8,10,'']] as const) expect(markClass(marking({...coin(move,50,agents),ekoScore:undefined}))).toBe(expected);
    expect(markClass(null)).toBe('');
  });
  it('keeps coral for Danger: a falling coin that is not Danger gets no ember', () => {
    expect(markClass(marking({ ...coin(-20, 50, 10), ekoScore: undefined }))).not.toMatch(/ember/);
  });
});
describe('Hot from trading activity, for any coin', () => {
  // Agent flow unmeasured, as on live rows today: only the activity path can make a coin Hot.
  const live = (volume1hUsd: number, trades1h: number, volumeBaselineUsd: number | undefined, change1hPct = 2, verdict: 'clear' | 'danger' = 'clear') => {
    const c = createRadarRows()[0];
    return { ...c, verdict, verdictPending: false, change1hPct, unavailable: ['flow' as const], flow: { ...c.flow, agentPct: 0 }, volume1hUsd, trades1h, volumeBaselineUsd };
  };
  it('needs last-hour volume at least HOT.ratio times the usual hour, with real trades and a price that is not falling', () => {
    const base = 1_000;
    const hitVol = Math.ceil(HOT.ratio * base);
    expect(heatOf(live(hitVol, HOT.trades, base))).toBe('hot');
    expect(heatOf(live(hitVol - 1, 40, base))).toBe('normal');
    expect(heatOf(live(30_000, HOT.trades - 1, base))).toBe('normal');
    expect(heatOf(live(HOT.volumeUsd - 1, 40, 100))).toBe('normal');
    expect(heatOf(live(30_000, 40, base, -0.1))).not.toBe('hot');
    // A dormant coin waking up has a usual hour of zero, so any qualifying hour is unusual.
    expect(heatOf(live(HOT.volumeUsd, HOT.trades, 0))).toBe('hot');
  });
  it('asks a coin with no earlier trading for a busy first hour instead', () => {
    expect(heatOf(live(HOT.newVolumeUsd, HOT.newTrades, undefined))).toBe('hot');
    expect(heatOf(live(HOT.newVolumeUsd - 1, 200, undefined))).toBe('normal');
    expect(heatOf(live(50_000, HOT.newTrades - 1, undefined))).toBe('normal');
  });
  it('reads heavy trading as Hot whatever the usual hour, unless the price is falling', () => {
    // A coin a few hours past its launch: $21,600 and 202 trades in the hour against a $271,650 usual hour.
    expect(heatOf(live(21_600, 202, 271_650, 3.4))).toBe('hot');
    expect(heatOf(live(HOT.heavyVolumeUsd, HOT.heavyTrades, 1_000_000))).toBe('hot');
    expect(heatOf(live(HOT.heavyVolumeUsd - 1, 500, 1_000_000))).toBe('normal');
    expect(heatOf(live(500_000, HOT.heavyTrades - 1, 1_000_000))).toBe('normal');
    expect(heatOf(live(21_600, 202, 271_650, -5))).not.toBe('hot');
    // A Danger row keeps its styling and still says Hot.
    expect(displayHeat(live(21_600, 202, 271_650, 3.4, 'danger'))).toBe('hot');
  });
  it('never reads Hot from a missing reading, and keeps agent buying as a second path', () => {
    expect(activityHot({ ...live(30_000, 40, 1_000), unavailable: ['flow', 'volume'] })).toBe(false);
    expect(activityHot({ ...live(30_000, 40, 1_000), volume1hUsd: undefined })).toBe(false);
    expect(heatOf(coin(0, 70, 30))).toBe('hot');
  });
  it('keeps Danger styling but still says Hot on a Danger coin with unusual trading', () => {
    const danger = live(30_000, 40, 1_000, 5, 'danger');
    expect(heatOf(danger)).toBe('avoid'); expect(displayHeat(danger)).toBe('hot'); expect(marking(danger)?.kind).toBe('ember');
    expect(displayHeat(live(100, 1, 1_000, 5, 'danger'))).toBe('avoid');
  });
});

describe('Robinhood Chain calibration and measured-activity warm shimmer', () => {
  const rh = HOT_BY_CHAIN.robinhood;
  const edgeRow = (opts: {
    vol: number; trades: number; base?: number; change?: number; buyers?: number; buyUsd?: number; sellUsd?: number;
    momentum?: number; verdict?: 'clear' | 'monitor' | 'danger';
  }) => {
    const c = createRadarRows()[0];
    const buyUsd = opts.buyUsd ?? opts.vol * 0.7;
    const sellUsd = opts.sellUsd ?? opts.vol - buyUsd;
    return {
      ...c,
      verdict: opts.verdict ?? 'clear',
      verdictPending: false,
      change1hPct: opts.change ?? 3,
      unavailable: ['flow' as const, 'signal' as const],
      flow: {
        ...c.flow,
        agentPct: 0,
        activity: { buys: Math.ceil(opts.trades / 2), sells: Math.floor(opts.trades / 2), buyUsd, sellUsd, netUsd: buyUsd - sellUsd, buyers: opts.buyers ?? 4, sellers: 2, unattributed: 0 },
      },
      ekoScore: { ...c.ekoScore!, missing: undefined, parts: { ...c.ekoScore!.parts, momentum: opts.momentum ?? 65 } },
      volume1hUsd: opts.vol,
      trades1h: opts.trades,
      volumeBaselineUsd: opts.base,
    };
  };

  it('lights up genuine Robinhood activity spikes and blocks 1-wallet self-pumps', () => {
    // 4.4x usual hour, 9 trades, $1,540 vol, 2 buyers -> Hot
    const harmonic = edgeRow({ vol: 1_540, trades: 9, base: 350, change: 5.2, buyers: 2 });
    expect(heatOf(harmonic, { thresholds: rh })).toBe('hot');
    expect(marking(harmonic, { thresholds: rh })).toEqual({ kind: 'shimmer', level: 2 });

    // Single-buyer self-pump is rejected by minBuyers: 2
    const singleWallet = edgeRow({ vol: 3_260, trades: 25, base: 204, change: 23.2, buyers: 1 });
    expect(activityHot(singleWallet, rh)).toBe(false);
    expect(heatOf(singleWallet, { thresholds: rh })).toBe('normal');

    // Busy first hour (<2h old, no baseline): $1,500 + 12 trades + >=2 buyers -> Hot
    expect(heatOf(edgeRow({ vol: 1_500, trades: 12, base: undefined, buyers: 5 }), { thresholds: rh })).toBe('hot');
    expect(heatOf(edgeRow({ vol: 1_499, trades: 20, base: undefined, buyers: 5 }), { thresholds: rh })).toBe('normal');

    // Heavy absolute hour: $3,500 + 25 trades -> Hot even against huge launch baseline
    expect(heatOf(edgeRow({ vol: 3_500, trades: 25, base: 50_000, buyers: 10 }), { thresholds: rh })).toBe('hot');
    expect(heatOf(edgeRow({ vol: 3_500, trades: 25, base: 50_000, buyers: 10, change: -1 }), { thresholds: rh })).not.toBe('hot');
  });

  it('gives subtle warm shimmer (mk-shimmer-1) from real buy/sell flow.activity when wallet labels are unavailable', () => {
    // Buy-dominated active coin (e.g. $4.1K vol, 99% buys, 6 buyers, +2.0%)
    const activeBuy = edgeRow({ vol: 4_140, trades: 12, base: 6_646, change: 2.0, buyers: 6, buyUsd: 4_100, sellUsd: 40 });
    expect(heatOf(activeBuy, { thresholds: rh })).toBe('normal');
    expect(marking(activeBuy, { thresholds: rh })).toEqual({ kind: 'shimmer', level: 1 });

    // Volume lifting >= 1.5x usual hour with momentum >= 60
    const lifting = edgeRow({ vol: 600, trades: 5, base: 350, change: 1.2, buyers: 3, buyUsd: 300, sellUsd: 300, momentum: 64 });
    expect(marking(lifting, { thresholds: rh })).toEqual({ kind: 'shimmer', level: 1 });

    // Rejects sell-dominated, single-buyer, low-volume, or falling rows
    expect(marking(edgeRow({ vol: 1_000, trades: 10, base: 2_000, change: 2.0, buyers: 5, buyUsd: 400, sellUsd: 600 }), { thresholds: rh })).toBeNull();
    expect(marking(edgeRow({ vol: 1_000, trades: 10, base: 2_000, change: 2.0, buyers: 1, buyUsd: 900, sellUsd: 100 }), { thresholds: rh })).toBeNull();
    expect(marking(edgeRow({ vol: 300, trades: 10, base: 500, change: 5.0, buyers: 5, buyUsd: 250, sellUsd: 50 }), { thresholds: rh })).toBeNull();
    expect(marking(edgeRow({ vol: 2_000, trades: 20, base: 500, change: -0.5, buyers: 8, buyUsd: 1_500, sellUsd: 500 }), { thresholds: rh })).toBeNull();
  });
});
