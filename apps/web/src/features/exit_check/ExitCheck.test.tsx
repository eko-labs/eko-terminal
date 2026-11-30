import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { activeCoinSlots } from '../../components/coinSlots';
import { featuresFrom } from '../../features';
import { DYOR } from '../../copy';
import feature from './index';
import ExitCheck, { ExitForm, ExitResult } from './ExitCheck';
import { ExitReplySchema, exitPath, formatPct, formatQuote, formatTokens, parseAmount, parsePct, REASON_TEXT, REASONS, type ExitReply } from './model';

const COIN = '0x5d2c41f39a0b77e8c6a1f3d920e4b18a6f7c0e35', WALLET = '0x3f9b6e21d07ac458e9f12b6d0c83a57e4f60d2b9';
const reply = (over: Partial<ExitReply> = {}): ExitReply => ExitReplySchema.parse({
  version: 1, coin: COIN, symbol: { text: 'MAPLE', flags: [], truncated: false }, status: 'sellable', message: 'The simulated sell went through.',
  block: 9_012_345, at: '2026-11-20T12:00:00.000Z', amount: '10000000', quote: { symbol: 'ETH', kind: 'ETH' },
  out: { quote: 0.8421, usd: 2652.62 }, atPrice: { quote: 0.879, usd: 2768.85 }, priceImpactPct: 3.12, feesPct: 1, totalPct: 4.2, ...over });
const FORBIDDEN = /guarantee|win rate|rug-proof|\bsafe\b|audited|will (pump|moon|go up)|mock|demo|fixture|sample|test data|placeholder/i;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('exit check model', () => {
  it('reads amounts and shares as typed, and builds the request', () => {
    expect(parseAmount(' 1,250,000 ')).toEqual({ amount: '1250000' });
    expect(parseAmount('0.5')).toEqual({ amount: '0.5' });
    for (const bad of ['', '0', '0.000', '-1', '1e6', 'abc', '1.2.3']) expect(parseAmount(bad)).toHaveProperty('error');
    expect(parsePct('50')).toEqual({ pct: 50 }); expect(parsePct('12.5%')).toEqual({ pct: 12.5 });
    for (const bad of ['0', '101', '', 'x', '1.234']) expect(parsePct(bad)).toHaveProperty('error');
    expect(exitPath(COIN, { kind: 'tokens', amount: '1250000' })).toBe(`/v2/coins/${COIN}/exit-check?amount=1250000`);
    expect(exitPath(COIN, { kind: 'pct', wallet: WALLET, pct: 25 })).toBe(`/v2/coins/${COIN}/exit-check?wallet=${WALLET}&pct=25`);
  });
  it('formats tokens, quote amounts and percentages plainly', () => {
    expect(formatTokens('10000000')).toBe('10,000,000'); expect(formatTokens('12.3456')).toBe('12.35'); expect(formatTokens('0.000123456')).toBe('0.0001235');
    expect(formatQuote(0.84213, 'ETH')).toBe('0.8421 ETH'); expect(formatQuote(1240.55, 'USDG')).toBe('1,240.6 USDG'); expect(formatQuote(2.5, 'TTWO')).toBe('2.5 TTWO');
    expect(formatPct(3.124)).toBe('3.12%'); expect(formatPct(41.27)).toBe('41.3%');
  });
  it('has words for every reason the edge gives', () => {
    for (const r of REASONS) { expect(REASON_TEXT[r]).toBeTruthy(); expect(REASON_TEXT[r]).not.toMatch(FORBIDDEN); }
  });
});

describe('exit check on the coin page', () => {
  it('adds a tool under the chart only while its flag is on; as a tool it opens straight to the panel', () => {
    const features = featuresFrom({ './features/exit_check/index.ts': { default: feature } });
    expect(activeCoinSlots(features, {})).toEqual([]);
    expect(activeCoinSlots(features, { exit_check: true })[0]?.tool?.label).toBe('Check a sell');
    const html = render(<ExitCheck coin={COIN} />);
    expect(html).toContain('Exit check'); expect(html).toContain('Check a sell'); expect(html).not.toContain('class="xc-panel"');
    const tool = render(<ExitCheck coin={COIN} close={() => {}} />);
    expect(tool).toContain('class="xc-panel"'); expect(tool).not.toContain('xc-key');
  });
  it('asks for tokens, or a share of the wallet once one is connected', () => {
    const tokens = render(<ExitForm busy={false} onCheck={() => {}} />);
    expect(tokens).toContain('Tokens to sell'); expect(tokens).not.toContain('Share of my wallet');
    const share = render(<ExitForm wallet={WALLET} busy={false} onCheck={() => {}} />);
    expect(share).toContain('Share of my wallet'); expect(share).toContain('Share of your balance (%)');
    for (const p of ['25%', '50%', '100%']) expect(share).toContain(p);
  });
  it('shows what a sell returns: out in the quote and USD, price impact, fees and taxes, the total', () => {
    const html = text(render(<ExitResult reply={reply({ holding: { wallet: WALLET as ExitReply['coin'], balance: '20000000', pct: 50 } })} />));
    expect(html).toContain('You would get about 0.8421 ETH (about $2,653)');
    expect(html).toContain('10,000,000 $ MAPLE (50% of the 20,000,000 your wallet holds)');
    expect(html).toContain('0.879 ETH (about $2,769)');
    expect(html).toContain('Price impact 3.12%'); expect(html).toContain('Fees and taxes 1.00%'); expect(html).toContain('4.20%');
    expect(html).toContain('block 9,012,345'); expect(html).toContain(DYOR);
    expect(html).not.toMatch(FORBIDDEN);
    // A quote in a stock token reads in that token.
    expect(text(render(<ExitResult reply={reply({ quote: { symbol: 'TTWO', kind: 'stock_token' }, out: { quote: 11.2, usd: 2520 } })} />))).toContain('11.2 TTWO (about $2,520)');
    // Not measured is said, not guessed.
    expect(text(render(<ExitResult reply={reply({ priceImpactPct: null, feesPct: null })} />))).toContain('Price impact Not measured');
  });
  it('says plainly when a coin cannot be sold, and when only this amount cannot', () => {
    const none = text(render(<ExitResult reply={reply({ status: 'cannot_sell', smallerSells: false, out: undefined, atPrice: undefined })} />));
    expect(none).toContain('This coin cannot be sold'); expect(none).toContain('reverted in the simulation'); expect(none).not.toContain('You would get');
    const some = text(render(<ExitResult reply={reply({ status: 'cannot_sell', smallerSells: true, out: undefined })} />));
    expect(some).toContain('This amount cannot be sold right now'); expect(some).toContain('a smaller amount may sell');
    const empty = text(render(<ExitResult reply={reply({ status: 'cannot_sell', why: 'no_liquidity', smallerSells: false, out: undefined })} />));
    expect(empty).toContain('This coin cannot be sold'); expect(empty).toContain('Its pool has no liquidity left, so selling 10,000,000 $ MAPLE returns nothing.');
    const thin = text(render(<ExitResult reply={reply({ status: 'cannot_sell', why: 'pool_limit', smallerSells: true, out: undefined })} />));
    expect(thin).toContain('The pool cannot take this amount'); expect(thin).toContain('would stop part way'); expect(thin).toContain('a smaller amount may sell');
    for (const t of [empty, thin]) expect(t).not.toMatch(FORBIDDEN);
  });
  it('says not checked, with the reason, when the edge could not check', () => {
    const hook = text(render(<ExitResult reply={reply({ status: 'not_checked', reason: 'unreviewed_hook', out: undefined })} />));
    expect(hook).toContain('Not checked'); expect(hook).toContain('hook EKO has not reviewed'); expect(hook).not.toContain('You would get');
    expect(text(render(<ExitResult reply={reply({ status: 'not_checked', reason: 'not_held' })} />))).toContain('Your wallet holds none of this coin.');
  });
});
