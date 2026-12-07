import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup as render } from 'react-dom/server';
import {
  HolderQualitySchema,
  HolderQualityView,
  holderQualityPath,
  holderSummary,
  type HolderQuality,
} from './HolderQualityPanel';

const COIN = '0x5d2c41f39a0b77e8c6a1f3d920e4b18a6f7c0e35';
const FORBIDDEN =
  /guarantee|win rate|rug-proof|\bsafe\b|audited|trustless|automated burn|ownerless|protects your robinhood account|will (pump|moon|go up)|mock|demo|fake|fixture|sample|test data|placeholder/i;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

const makeReply = (over: Partial<HolderQuality> = {}): HolderQuality =>
  HolderQualitySchema.parse({
    version: 2,
    coin: COIN,
    asOfBlock: 9_012_345,
    history: { complete: true, since: 1_800_000_000 },
    totalHolders: 240,
    realHolders: 210,
    dustHolders: 30,
    dustPct: 12.5,
    transferOnlyHolders: 10,
    transferOnlyPct: 4.2,
    thresholdMode: 'usd',
    thresholdUsd: 10,
    trend: [
      { ts: 1_800_000_000, holders: 12 },
      { ts: 1_800_001_200, holders: 85 },
      { ts: 1_800_002_400, holders: 164 },
      { ts: 1_800_003_600, holders: 240 },
    ],
    ...over,
  });

describe('holder quality model', () => {
  it('builds the v2 endpoint path and validates the payload with Zod', () => {
    expect(holderQualityPath(COIN)).toBe(`/v2/coins/${COIN}/holder-quality`);
    expect(HolderQualitySchema.safeParse(makeReply()).success).toBe(true);
    expect(HolderQualitySchema.safeParse({ version: 1, coin: COIN }).success).toBe(false);
    expect(HolderQualitySchema.safeParse({ ...makeReply(), dustPct: 120 }).success).toBe(false);
  });

  it('produces plain-English 1-line summaries for healthy, inflated, fallback, and empty holder sets', () => {
    expect(holderSummary(makeReply({ totalHolders: 0, realHolders: 0, dustHolders: 0, dustPct: 0, transferOnlyHolders: 0, transferOnlyPct: 0 }))).toBe(
      'No active holders recorded yet.',
    );

    expect(holderSummary(makeReply())).toBe(
      '210 of 240 holders hold at least $10 (13% dust, 4% never bought).',
    );

    expect(
      holderSummary(
        makeReply({
          totalHolders: 412,
          realHolders: 189,
          dustHolders: 223,
          dustPct: 54.1,
          transferOnlyHolders: 82,
          transferOnlyPct: 19.9,
        }),
      ),
    ).toBe('189 of 412 holders hold at least $10 (54% dust, 20% never bought) — headline holder count looks inflated.');

    expect(
      holderSummary(
        makeReply({
          totalHolders: 100,
          realHolders: 80,
          dustHolders: 20,
          dustPct: 20,
          transferOnlyHolders: 45,
          transferOnlyPct: 45,
        }),
      ),
    ).toBe('80 of 100 holders hold at least $10 (20% dust, 45% never bought) — headline holder count looks inflated.');

    expect(
      holderSummary(
        makeReply({
          thresholdMode: 'supply_pct',
          thresholdUsd: null,
        }),
      ),
    ).toBe('210 of 240 holders hold at least 0.01% of supply (13% dust, 4% never bought).');
  });
});

describe('HolderQualityView', () => {
  it('renders headline, 3-stat strip, split bar, and sparkline without banned claims', () => {
    const html = render(<HolderQualityView reply={makeReply()} />);
    const plain = text(html);

    expect(plain).toContain('210 of 240 holders hold at least $10 (13% dust, 4% never bought).');
    expect(plain).toContain('Real holders (≥ $10)');
    expect(plain).toContain('Dust (< $10)');
    expect(plain).toContain('Never bought (airdrop/transfer)');
    expect(plain).toContain('12 → 240');
    expect(plain).toContain('(+228)');
    expect(html).toContain('viewBox="0 0 240 44"');
    expect(html).toContain('hq-bar-real');
    expect(html).toContain('hq-bar-dust');
    expect(plain).not.toMatch(FORBIDDEN);
  });

  it('flags inflated holder counts and omits sparkline when fewer than 2 trend points exist', () => {
    const html = render(
      <HolderQualityView
        reply={makeReply({
          totalHolders: 412,
          realHolders: 189,
          dustHolders: 223,
          dustPct: 54.1,
          transferOnlyHolders: 82,
          transferOnlyPct: 19.9,
          trend: [{ ts: 1_800_000_000, holders: 412 }],
        })}
      />,
    );
    const plain = text(html);

    expect(html).toContain('hq-lead is-warn');
    expect(plain).toContain('headline holder count looks inflated.');
    expect(html).not.toContain('viewBox="0 0 240 44"');
    expect(plain).not.toMatch(FORBIDDEN);
  });

  it('renders flat sparklines cleanly and surfaces partial-history and supply-fallback notes', () => {
    const html = render(
      <HolderQualityView
        reply={makeReply({
          thresholdMode: 'supply_pct',
          thresholdUsd: null,
          history: { complete: false, since: 1_800_003_600 },
          trend: [
            { ts: 1_800_000_000, holders: 50 },
            { ts: 1_800_003_600, holders: 50 },
          ],
        })}
      />,
    );
    const plain = text(html);

    expect(html).toContain('viewBox="0 0 240 44"');
    expect(html).not.toContain('NaN');
    expect(plain).toContain('0.01%');
    expect(plain).toContain('Counted since EKO started following this coin (2027-01-15 09:00 UTC)');
    expect(plain).not.toMatch(FORBIDDEN);
  });
});
