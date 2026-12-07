import { describe, expect, it } from 'vitest';
import type { RadarRow } from '@eko/shared';
import { createRadarRows } from '../../mocks/demo/radar';
import { filterRows, type RadarExtraFilters } from './radarModel';

const BASE = createRadarRows()[0]!;
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as RadarRow['address'];

function makeRow(id: number, over: Partial<RadarRow> = {}): RadarRow {
  return {
    ...BASE,
    address: addr(id),
    verdict: 'clear',
    verdictPending: false,
    hardDanger: undefined,
    sellCheck: { status: 'sellable', asOfBlock: 100, checkedAt: '2026-12-06T00:00:00.000Z' },
    unavailable: [],
    liquidityUsd: 15_000,
    marketCapUsd: 75_000,
    trades1h: 12,
    volume1hUsd: 4_500,
    realHolders: 60,
    neverBoughtPct: 12.5,
    launchpad: 'pons',
    stage: 'curve',
    ...over,
  };
}

describe('Tradeable filter', () => {
  it('keeps non-danger, non-refused, liquid coins with recent activity and drops traps, illiquid, or dead rows', () => {
    const okClear = makeRow(1, { verdict: 'clear', liquidityUsd: 1_000, trades1h: 1 });
    const okMonitor = makeRow(2, { verdict: 'monitor', liquidityUsd: 25_000, trades1h: 8 });
    const danger = makeRow(3, { verdict: 'danger' });
    const hardDanger = makeRow(4, { verdict: 'monitor', hardDanger: true });
    const refusedSell = makeRow(5, { sellCheck: { status: 'refused', asOfBlock: 100, checkedAt: '2026-12-06T00:00:00.000Z' } });
    const thinLiq = makeRow(6, { liquidityUsd: 999.99 });
    const unavailableLiq = makeRow(7, { liquidityUsd: 50_000, unavailable: ['liquidity'] });
    const zeroTrades = makeRow(8, { trades1h: 0, volume1hUsd: 5_000 });
    const mockFallbackVol = makeRow(9, { trades1h: undefined, volume1hUsd: 250 });
    const mockFallbackUnset = makeRow(10, { trades1h: undefined, volume1hUsd: undefined });
    const mockFallbackZeroVol = makeRow(11, { trades1h: undefined, volume1hUsd: 0 });

    const rows = [
      okClear,
      okMonitor,
      danger,
      hardDanger,
      refusedSell,
      thinLiq,
      unavailableLiq,
      zeroTrades,
      mockFallbackVol,
      mockFallbackUnset,
      mockFallbackZeroVol,
    ];

    expect(filterRows(rows, 'Tradeable', 'All').map((r) => r.address)).toEqual([
      okClear.address,
      okMonitor.address,
      mockFallbackVol.address,
      mockFallbackUnset.address,
    ]);
  });
});

describe('Market cap extra filters', () => {
  const zero = makeRow(1, { marketCapUsd: 0 });
  const missing = makeRow(2, { marketCapUsd: undefined });
  const unavailable = makeRow(3, { marketCapUsd: 30_000, unavailable: ['marketCap'] });
  const micro = makeRow(4, { marketCapUsd: 9_999 });
  const lowEdge = makeRow(5, { marketCapUsd: 10_000 });
  const under50Edge = makeRow(6, { marketCapUsd: 49_999 });
  const at50k = makeRow(7, { marketCapUsd: 50_000 });
  const at250k = makeRow(8, { marketCapUsd: 250_000 });
  const big = makeRow(9, { marketCapUsd: 250_001 });
  const rows = [zero, missing, unavailable, micro, lowEdge, under50Edge, at50k, at250k, big];

  it('keeps all rows when mcap is any or omitted', () => {
    expect(filterRows(rows, 'All', 'All')).toHaveLength(rows.length);
    expect(filterRows(rows, 'All', 'All', false, 'balanced', { mcap: 'any' })).toHaveLength(rows.length);
  });

  it('filters under50k (0 < marketCapUsd < 50_000)', () => {
    expect(filterRows(rows, 'All', 'All', false, 'balanced', { mcap: 'under50k' }).map((r) => r.address)).toEqual([
      micro.address,
      lowEdge.address,
      under50Edge.address,
    ]);
  });

  it('filters 10k_250k (10_000 <= marketCapUsd <= 250_000)', () => {
    expect(filterRows(rows, 'All', 'All', false, 'balanced', { mcap: '10k_250k' }).map((r) => r.address)).toEqual([
      lowEdge.address,
      under50Edge.address,
      at50k.address,
      at250k.address,
    ]);
  });

  it('filters over250k (marketCapUsd >= 250_000)', () => {
    expect(filterRows(rows, 'All', 'All', false, 'balanced', { mcap: 'over250k' }).map((r) => r.address)).toEqual([
      at250k.address,
      big.address,
    ]);
  });
});

describe('Holder quality extra filters', () => {
  it('filters by minRealHolders (0, 25+, 100+) and treats missing as 0', () => {
    const unknown = makeRow(1, { realHolders: undefined });
    const small = makeRow(2, { realHolders: 24 });
    const mid = makeRow(3, { realHolders: 25 });
    const high = makeRow(4, { realHolders: 100 });
    const whale = makeRow(5, { realHolders: 250 });
    const rows = [unknown, small, mid, high, whale];

    expect(filterRows(rows, 'All', 'All', false, 'balanced', { minRealHolders: 0 })).toHaveLength(5);
    expect(filterRows(rows, 'All', 'All', false, 'balanced', { minRealHolders: 25 }).map((r) => r.address)).toEqual([
      mid.address,
      high.address,
      whale.address,
    ]);
    expect(filterRows(rows, 'All', 'All', false, 'balanced', { minRealHolders: 100 }).map((r) => r.address)).toEqual([
      high.address,
      whale.address,
    ]);
  });

  it('filters cleanHolders (<35% never bought) while keeping rows whose holder quality has not loaded yet', () => {
    const notLoaded = makeRow(1, { neverBoughtPct: undefined });
    const cleanZero = makeRow(2, { neverBoughtPct: 0 });
    const cleanEdge = makeRow(3, { neverBoughtPct: 34.9 });
    const farmedEdge = makeRow(4, { neverBoughtPct: 35 });
    const farmedHeavy = makeRow(5, { neverBoughtPct: 82 });
    const rows = [notLoaded, cleanZero, cleanEdge, farmedEdge, farmedHeavy];

    expect(filterRows(rows, 'All', 'All', false, 'balanced', { cleanHolders: false })).toHaveLength(5);
    expect(filterRows(rows, 'All', 'All', false, 'balanced', { cleanHolders: true }).map((r) => r.address)).toEqual([
      notLoaded.address,
      cleanZero.address,
      cleanEdge.address,
    ]);
  });
});

describe('Combined Radar filters', () => {
  it('intersects Tradeable, stage, MCap, minRealHolders, and cleanHolders together', () => {
    const winner = makeRow(1, {
      stage: 'graduated',
      launchpad: 'pons',
      marketCapUsd: 120_000,
      realHolders: 140,
      neverBoughtPct: 18,
      liquidityUsd: 20_000,
      trades1h: 15,
    });
    const wrongStage = makeRow(2, {
      stage: 'curve',
      launchpad: 'pons',
      marketCapUsd: 120_000,
      realHolders: 140,
      neverBoughtPct: 18,
    });
    const tooFewHolders = makeRow(3, {
      stage: 'graduated',
      launchpad: 'pons',
      marketCapUsd: 120_000,
      realHolders: 45,
      neverBoughtPct: 18,
    });
    const farmed = makeRow(4, {
      stage: 'graduated',
      launchpad: 'pons',
      marketCapUsd: 120_000,
      realHolders: 140,
      neverBoughtPct: 40,
    });
    const tooSmallMcap = makeRow(5, {
      stage: 'graduated',
      launchpad: 'pons',
      marketCapUsd: 8_000,
      realHolders: 140,
      neverBoughtPct: 10,
    });
    const illiquid = makeRow(6, {
      stage: 'graduated',
      launchpad: 'pons',
      marketCapUsd: 120_000,
      realHolders: 140,
      neverBoughtPct: 10,
      liquidityUsd: 500,
    });

    const extra: RadarExtraFilters = {
      mcap: '10k_250k',
      minRealHolders: 100,
      cleanHolders: true,
    };

    const result = filterRows(
      [winner, wrongStage, tooFewHolders, farmed, tooSmallMcap, illiquid],
      'Tradeable',
      'Migrated',
      false,
      'balanced',
      extra,
    );
    expect(result.map((r) => r.address)).toEqual([winner.address]);
  });
});
