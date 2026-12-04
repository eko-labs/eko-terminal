import { describe, expect, it } from 'vitest';
import { buildProofCardModel, type ProofCardModel, type ProofCardVerdict } from './proofCard';

const FORBIDDEN_CLAIMS = /\b(safe|audited|trustless|guaranteed|win rate|rug-proof|official|automated burn|ownerless)\b|protects your robinhood account/i;

function allCardStrings(model: ProofCardModel): string[] {
  return [
    model.chainLine,
    model.blockText ?? '',
    model.symbolText,
    model.nameText ?? '',
    model.addressShort,
    model.verdictLabel,
    model.reasonText,
    ...model.tiles.flatMap((t) => [t.label, t.value]),
    model.urlText,
    model.disclaimerText,
    model.filename,
  ];
}

describe('buildProofCardModel', () => {
  it('builds a coral Danger proof card when verdict is danger and sell is refused', () => {
    const model = buildProofCardModel({
      address: '0xc84b9e1234567890abcdef1234567890abcdbd35',
      symbol: 'FROG',
      name: 'Frog Token',
      verdict: 'danger',
      reason: 'Sell simulation reverted on pool route at this block.',
      block: 129_284_220,
      exitCost1kPct: 99.4,
      sellRefused: true,
      insidersDumpUsd100: 17.4,
      liquidityUsd: 42_500,
      top10Pct: 68.2,
      score: 10,
    });

    expect(model.width).toBe(1200);
    expect(model.height).toBe(630);
    expect(model.isDanger).toBe(true);
    expect(model.palette.ground).toBe('#050709');
    expect(model.palette.surface).toBe('#0b0f14');
    expect(model.palette.border).toBe('#5a3431');
    expect(model.palette.accent).toBe('#f08c7e');

    expect(model.chainLine).toBe('ROBINHOOD CHAIN · BLOCK #129,284,220');
    expect(model.symbolText).toBe('$FROG');
    expect(model.nameText).toBe('Frog Token');
    expect(model.addressShort).toBe('0xc84b…bd35');
    expect(model.verdictLabel).toBe('DANGER');
    expect(model.reasonText).toBe('Sell simulation reverted on pool route at this block.');

    expect(model.tiles).toEqual([
      { label: 'EXIT AT $1K', value: 'Sell refused', tone: 'danger' },
      { label: 'IF INSIDERS DUMP', value: '$100 → $17', tone: 'danger' },
      { label: 'TOP 10 HOLD', value: '68%', tone: 'danger' },
      { label: 'EKO SCORE', value: '10 / 100', tone: 'danger' },
    ]);

    expect(model.urlText).toBe('ekoterminal.com/coin/0xc84b…bd35');
    expect(model.disclaimerText).toBe(
      'Block-stamped pre-trade check · Not financial advice · Built on Robinhood Chain (not affiliated)',
    );
    expect(model.filename).toBe('eko-frog-block-129284220.png');
  });

  it('builds a Monitor proof card with liquidity fallback and repeat buyers override', () => {
    const model = buildProofCardModel({
      address: '0x1234567890abcdef1234567890abcdef12349988',
      symbol: '$TIDE',
      name: 'Tide',
      verdict: 'monitor',
      reason: 'Bundled wallets hold 28% of circulating supply.',
      block: 129_300_005,
      exitCost1kPct: 14.26,
      sellRefused: false,
      liquidityUsd: 84_200,
      top10Pct: 34.4,
      score: 58,
      smartBuyers: 6,
    });

    expect(model.isDanger).toBe(false);
    expect(model.palette.border).toBe('#1b3446');
    expect(model.palette.accent).toBe('#8fcaf0');
    expect(model.symbolText).toBe('$TIDE');
    expect(model.nameText).toBeNull(); // matches symbol case-insensitively
    expect(model.verdictLabel).toBe('MONITOR');

    expect(model.tiles).toEqual([
      { label: 'EXIT AT $1K', value: '14.3%', tone: 'monitor' },
      { label: 'LIQUIDITY', value: '$84K', tone: 'default' },
      { label: 'TOP 10 HOLD', value: '34%', tone: 'monitor' },
      { label: 'REPEAT BUYERS', value: '6', tone: 'accent' },
    ]);
  });

  it('builds a Clear (NO FLAGS) card, sanitizes untrusted control characters, and truncates long reasons', () => {
    const longReason = 'A'.repeat(140);
    const model = buildProofCardModel({
      address: '0x99887766554433221100aabbccddeeff11223344',
      symbol: 'CA\u202E\u0007LM\u200B',
      name: 'Calm\u0000 Coin',
      verdict: 'clear',
      reason: longReason,
      block: 129_301_000,
      exitCost1kPct: 2.1,
      liquidityUsd: 1_450_000,
      top10Pct: 18.7,
      score: 86,
      smartBuyers: 0,
    });

    expect(model.verdictLabel).toBe('NO FLAGS');
    expect(model.symbolText).toBe('$CALM');
    expect(model.nameText).toBe('Calm Coin');
    expect(model.reasonText.length).toBeLessThanOrEqual(96);
    expect(model.reasonText.endsWith('…')).toBe(true);

    expect(model.tiles).toEqual([
      { label: 'EXIT AT $1K', value: '2.1%', tone: 'accent' },
      { label: 'LIQUIDITY', value: '$1.45M', tone: 'default' },
      { label: 'TOP 10 HOLD', value: '19%', tone: 'accent' },
      { label: 'EKO SCORE', value: '86 / 100', tone: 'accent' },
    ]);
  });

  it('shows CHECKING and em-dashes cleanly when metrics and block are missing', () => {
    const model = buildProofCardModel({
      address: '0xabcd1234567890abcdef1234567890abcdef5678',
    });

    expect(model.chainLine).toBe('ROBINHOOD CHAIN');
    expect(model.blockText).toBeNull();
    expect(model.symbolText).toBe('0xabcd…5678');
    expect(model.verdictLabel).toBe('CHECKING');
    expect(model.filename).toBe('eko-coin-block-latest.png');

    expect(model.tiles).toEqual([
      { label: 'EXIT AT $1K', value: '—', tone: 'muted' },
      { label: 'LIQUIDITY', value: '—', tone: 'muted' },
      { label: 'TOP 10 HOLD', value: '—', tone: 'muted' },
      { label: 'EKO SCORE', value: '—', tone: 'muted' },
    ]);
  });

  it('never emits forbidden claim words across any verdict state', () => {
    const verdicts: ProofCardVerdict[] = ['danger', 'monitor', 'clear', 'info', 'pending', null, undefined];
    for (const verdict of verdicts) {
      for (const sellRefused of [false, true]) {
        const model = buildProofCardModel({
          address: '0xc84b9e1234567890abcdef1234567890abcdbd35',
          symbol: 'TEST',
          verdict,
          sellRefused,
          block: 129_284_220,
          exitCost1kPct: 3.5,
          liquidityUsd: 25_000,
          top10Pct: 22,
          score: 78,
        });
        for (const text of allCardStrings(model)) {
          expect(text).not.toMatch(FORBIDDEN_CLAIMS);
        }
      }
    }
  });
});
