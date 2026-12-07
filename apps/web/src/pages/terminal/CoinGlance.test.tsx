import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CoinCard, Verdict } from '@eko/shared';
import { CoinGlance, holdersGlance, realHoldersGlance, sellGlance, topTradersGlance, verdictGlance, type TopTradersGlanceData } from './CoinGlance';
import { Dots, GlanceTile } from '../../components/GlanceTile';
import type { HolderQuality } from './HolderQualityPanel';

const card = (over: Partial<{ honeypot: boolean; exit: number; flags: string[]; top10: number }> = {}) => ({
  tradeability: { honeypot: over.honeypot ?? false, exitCostPct: { usd100: over.exit ?? 4, usd1k: over.exit ?? 4, usd10k: over.exit ?? 4 }, buyTaxPct: 0, sellTaxPct: 0 },
  supply: { top10Pct: over.top10 ?? 22, devPct: 3.8, bundlesHeldPct: 2.2 },
  meta: { tradeability: { flags: over.flags ?? ['sell_check_sellable'] } },
}) as unknown as CoinCard;
const verdict = (level: Verdict['level'], ids: [string, string][] = []) =>
  ({ level, playbooks: ids.map(([id, l]) => ({ id, level: l })) }) as unknown as Verdict;

describe('the coin page glance row', () => {
  it('says the verdict in a word and its strongest flags, danger first', () => {
    expect(verdictGlance(verdict('danger', [['fee_trap_pool', 'danger'], ['clone_swarm', 'danger'], ['tax_trap', 'monitor']]))).toMatchObject({ value: 'Danger', tone: 'bad' });
    expect(verdictGlance(verdict('monitor', [['tax_trap', 'monitor'], ['launch_snipers', 'info']]))!.line.split(' · ')).toHaveLength(1);
    expect(verdictGlance(verdict('clear'))).toEqual({ value: 'Clear', line: 'No red flags found', tone: 'good' });
  });
  it('answers "can you sell?" plainly: yes, costly, no or not checked', () => {
    expect(sellGlance(card())).toEqual({ value: 'Yes', line: 'A $1K round trip costs 4%', tone: 'good', gauge: 4 });
    expect(sellGlance(card({ exit: 62.5 }))).toEqual({ value: 'Costly', line: 'A $1K round trip loses 62.5%', tone: 'bad', gauge: 62.5 });
    expect(sellGlance(card({ flags: ['sell_check_refused'] }))).toMatchObject({ value: 'No', tone: 'bad' });
    expect(sellGlance(card({ flags: ['sell_check_not_available'] }))).toMatchObject({ value: 'Not checked', tone: 'neutral' });
  });
  it('shows the top ten\'s share with the dev and bundles beside it', () => {
    expect(holdersGlance(card({ top10: 77 }))).toEqual({ value: '77%', line: 'Dev 3.8% · bundles 2.2%', tone: 'bad', gauge: 77 });
  });
  it('says "Partly checked", not Clear, for a coin graded on part of its history (EKO started following it late)', () => {
    const partial = { ...verdict('clear'), historyPartial: { since: '2026-11-21T00:01:53.000Z' } } as Verdict;
    expect(verdictGlance(partial)).toEqual({ value: 'Partly checked', line: 'Holders and early buyers not counted', tone: 'neutral' });
    // A finding still reads as the finding.
    expect(verdictGlance({ ...verdict('danger', [['fake_mcap', 'danger']]), historyPartial: { since: '2026-11-21T00:01:53.000Z' } } as Verdict)).toMatchObject({ value: 'Danger' });
    const late = { ...card(), meta: { supply: { confidence: 0, asOfBlock: 1, missing: ['top10Pct', 'devPct', 'bundlesHeldPct', 'freshWalletsPct', 'exemptWalletsHeldPct'], flags: ['history_partial'] } } } as unknown as CoinCard;
    expect(holdersGlance(late)).toEqual({ value: 'Not checked', line: 'EKO started following it after launch', tone: 'neutral' });
  });
  it('draws odds as ten dots, filled for "N in 10"', () => {
    const html = renderToStaticMarkup(<Dots filled={3} tone="watch" />);
    expect(html.match(/class="on"/g)).toHaveLength(3); expect(html).toContain('aria-label="3 in 10"');
    expect(renderToStaticMarkup(<GlanceTile label="The Odds" value="3 in 10" dots={3} line="lasted a day" tone="watch" />)).toContain('glance-watch');
  });

  it('summarises real holders: compact count, clean breakdown, and dust / never-bought tones', () => {
    const hq = (over: Partial<HolderQuality> = {}): HolderQuality => ({
      version: 2,
      coin: '0x5d2c41f39a0b77e8c6a1f3d920e4b18a6f7c0e35',
      asOfBlock: 9_000_000,
      history: { complete: true, since: 1_800_000_000 },
      totalHolders: 220,
      realHolders: 189,
      dustHolders: 31,
      dustPct: 14.1,
      transferOnlyHolders: 18,
      transferOnlyPct: 8.2,
      thresholdMode: 'usd',
      thresholdUsd: 10,
      trend: [],
      ...over,
    });

    expect(realHoldersGlance(null)).toBeNull();
    expect(realHoldersGlance(undefined)).toBeNull();
    expect(realHoldersGlance(hq({ totalHolders: 0, realHolders: 0, dustHolders: 0, dustPct: 0, transferOnlyHolders: 0, transferOnlyPct: 0 }))).toBeNull();

    expect(realHoldersGlance(hq())).toEqual({
      value: '189',
      line: '8% never bought · 14% dust',
      tone: 'good',
    });
    expect(realHoldersGlance(hq({ realHolders: 3400, totalHolders: 3800, transferOnlyPct: 5, dustPct: 10.5 }))).toEqual({
      value: '3.4K',
      line: '5% never bought · 11% dust',
      tone: 'good',
    });
    expect(realHoldersGlance(hq({ realHolders: 189, totalHolders: 189, dustHolders: 0, dustPct: 0, transferOnlyHolders: 0, transferOnlyPct: 0 }))).toEqual({
      value: '189',
      line: 'of 189 total · all bought ≥$10',
      tone: 'good',
    });
    expect(realHoldersGlance(hq({ dustPct: 45, transferOnlyPct: 12 }))).toMatchObject({ tone: 'watch', line: '12% never bought · 45% dust' });
    expect(realHoldersGlance(hq({ dustPct: 15, transferOnlyPct: 38 }))).toMatchObject({ tone: 'watch', line: '38% never bought · 15% dust' });
    expect(realHoldersGlance(hq({ dustPct: 68.4, transferOnlyPct: 10 }))).toMatchObject({ tone: 'bad', line: '10% never bought · 68% dust' });
    expect(realHoldersGlance(hq({ dustPct: 20, transferOnlyPct: 64.6 }))).toMatchObject({ tone: 'bad', line: '65% never bought · 20% dust' });
  });

  it('summarises top 5 traders P&L: balanced, heavy paper overhang, neutral, native fallback, and empty/unpriced', () => {
    const trader = (rn: number, ru: number | null, un: number, uu: number | null) => ({
      realized: { native: rn, usd: ru },
      unrealized: { native: un, usd: uu },
    });
    const tt = (over: Partial<TopTradersGlanceData> = {}): TopTradersGlanceData => ({
      native: 'ETH',
      traders: [
        trader(1.5, 3000, 0.5, 1000),
        trader(0.75, 1500, 0.25, 500),
        trader(0.25, 500, 0.25, 500),
      ],
      ...over,
    });

    expect(topTradersGlance(null)).toBeNull();
    expect(topTradersGlance(undefined)).toBeNull();
    expect(topTradersGlance(tt({ traders: [] }))).toBeNull();
    expect(topTradersGlance(tt({ unpriced: 'no_price' }))).toBeNull();
    expect(topTradersGlance(tt({ unpriced: 'quote_not_converted' }))).toBeNull();

    // Balanced realized vs unrealized: good
    expect(topTradersGlance(tt())).toEqual({
      value: '+$5.00K cashed',
      line: '+$2.00K on paper (top 3)',
      tone: 'good',
    });

    // Heavy paper overhang (> 2x realized) and caps sum at first 5 traders
    expect(topTradersGlance(tt({
      traders: [
        trader(0.1, 200, 1.0, 2000),
        trader(0.1, 200, 0.8, 1600),
        trader(0.1, 200, 0.6, 1200),
        trader(0.1, 200, 0.4, 800),
        trader(0.1, 200, 0.2, 400),
        // 6th trader must not be included in the top 5 total
        trader(50, 100_000, 0, 0),
      ],
    }))).toEqual({
      value: '+$1.00K cashed',
      line: '+$6.00K on paper (top 5)',
      tone: 'watch',
    });

    // Negative / flat P&L: neutral
    expect(topTradersGlance(tt({
      traders: [trader(-0.5, -1000, 0, 0)],
    }))).toEqual({
      value: '-$1.00K cashed',
      line: '$0.00 on paper (top 1)',
      tone: 'neutral',
    });

    // Native fallback when USD price is null
    expect(topTradersGlance(tt({
      traders: [trader(2.5, null, 1.0, null)],
    }))).toEqual({
      value: '+2.5 ETH cashed',
      line: '+1 ETH on paper (top 1)',
      tone: 'good',
    });
  });

  it('renders CoinGlance safely in SSR with or without an optional coin prop', () => {
    const fullCard = {
      ...card(),
      control: { canMint: false, canPause: false, canBlacklist: false, canChangeTax: false, upgradeable: false },
    } as unknown as CoinCard;
    const withoutCoin = renderToStaticMarkup(<CoinGlance card={fullCard} verdict={verdict('clear')} onVerdict={() => undefined} />);
    const withCoin = renderToStaticMarkup(<CoinGlance coin="0x5d2c41f39a0b77e8c6a1f3d920e4b18a6f7c0e35" card={fullCard} verdict={verdict('clear')} onVerdict={() => undefined} />);
    expect(withoutCoin).toContain('Can you sell?');
    expect(withCoin).toContain('Can you sell?');
  });
});
