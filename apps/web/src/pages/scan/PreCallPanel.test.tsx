import { renderToStaticMarkup as render } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as apiModule from '../../lib/api';
import {
  formatMoney,
  formatOffset,
  formatPct,
  formatUtcClock,
  PRECALL_DISCLAIMER,
  PRECALL_PRESETS,
  PRECALL_WINDOWS,
  PreCallPanel,
  preCallPath,
  PreCallReportSchema,
  preCallSummary,
  PreCallView,
  type PreCallReport,
} from './PreCallPanel';

const COIN = '0x5d2c41f39a0b77e8c6a1f3d920e4b18a6f7c0e35';
const W = (n: number) => `0x${(0x3f9b6e21d07ac458e9f12b6d0c83a57e4f60d2b0n + BigInt(n)).toString(16)}`;
const CALL_TS = Date.UTC(2026, 11, 6, 19, 0, 0) / 1000; // 2026-12-06 19:00 UTC

const FORBIDDEN = /guarantee|win rate|rug-proof|\bsafe\b|audited|trustless|automated burn|ownerless|will (pump|moon|go up)|protects your robinhood account|signalos|mock|demo|fake|fixture|sample|test data|placeholder/i;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const amt = (usd: number) => ({ native: Number((usd / 3000).toPrecision(6)), usd });

function makeReport(over: Partial<PreCallReport> = {}): PreCallReport {
  return PreCallReportSchema.parse({
    version: 2,
    coin: COIN,
    asOfBlock: 9_012_345,
    native: 'ETH',
    callTs: CALL_TS,
    windowMin: 15,
    afterWindowMin: 60,
    history: { complete: true, since: CALL_TS - 7200 },
    preBuyers: 6,
    sellersAfter: 4,
    dumpedCount: 3,
    preBought: amt(4100),
    soldAfter: amt(3800),
    dumpedSharePct: 82,
    wallets: [
      {
        wallet: W(1),
        roles: ['dev'],
        preBought: amt(1500),
        postSold: amt(1900),
        preBuys: 2,
        postSells: 1,
        firstBuySecBefore: 480,
        firstSellSecAfter: 180,
        soldPct: 100,
        dumpedAfter: true,
      },
      {
        wallet: W(2),
        roles: ['bundle', 'sniper'],
        preBought: amt(1200),
        postSold: amt(950),
        preBuys: 1,
        postSells: 2,
        firstBuySecBefore: 240,
        firstSellSecAfter: 540,
        soldPct: 68.5,
        dumpedAfter: true,
      },
      {
        wallet: W(3),
        roles: [],
        preBought: amt(600),
        postSold: { native: 0, usd: 0 },
        preBuys: 1,
        postSells: 0,
        firstBuySecBefore: 45,
        firstSellSecAfter: null,
        soldPct: 0,
        dumpedAfter: false,
      },
    ],
    ...over,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PreCallPanel model and helpers', () => {
  it('builds the v2 precall URL with integer callTs and windowMin', () => {
    expect(preCallPath(COIN, CALL_TS + 0.9, 15)).toBe(`/v2/coins/${COIN}/precall?at=${CALL_TS}&windowMin=15`);
  });

  it('formats plain-English summary headlines across all states', () => {
    expect(preCallSummary(makeReport())).toBe(
      '6 wallets bought $4.10K in the 15 min before 19:00 UTC; 4 sold $3.80K (82% of those tokens) after.',
    );

    expect(preCallSummary(makeReport({ preBuyers: 0, sellersAfter: 0, dumpedCount: 0, wallets: [] }))).toBe(
      'No wallets bought in the 15 min before 19:00 UTC.',
    );

    expect(preCallSummary(makeReport({ preBuyers: 1, sellersAfter: 0, dumpedCount: 0, preBought: amt(500), soldAfter: amt(0), dumpedSharePct: 0 }))).toBe(
      '1 wallet bought $500 in the 15 min before 19:00 UTC; none sold after.',
    );

    expect(preCallSummary(makeReport({
      preBuyers: 2,
      sellersAfter: 1,
      preBought: { native: 1.5, usd: null },
      soldAfter: { native: 0.75, usd: null },
      dumpedSharePct: 50.5,
    }))).toBe('2 wallets bought 1.5 ETH in the 15 min before 19:00 UTC; 1 sold 0.75 ETH (50.5% of those tokens) after.');

    expect(preCallSummary(makeReport({ unpriced: 'quote_not_converted', preBuyers: 0, wallets: [] }))).toContain('does not price');
    expect(preCallSummary(makeReport({ unpriced: 'no_price', preBuyers: 0, wallets: [] }))).toBe('No trades recorded on this coin yet.');
  });

  it('formats money, offsets, percentages, and UTC clock cleanly', () => {
    expect(formatUtcClock(CALL_TS)).toBe('19:00 UTC');
    expect(formatMoney({ native: 1.2345, usd: null }, 'ETH')).toBe('1.23 ETH');
    expect(formatMoney({ native: 1, usd: 4100 }, 'ETH')).toBe('$4.10K');
    expect(formatPct(82)).toBe('82%');
    expect(formatPct(82.4)).toBe('82.4%');
    expect([30, 240, 5400].map(s => formatOffset(s, 'before'))).toEqual(['30s before', '4m before', '1.5h before']);
    expect([15, 180].map(s => formatOffset(s, 'after'))).toEqual(['15s after', '3m after']);
  });

  it('rejects malformed payloads via PreCallReportSchema', () => {
    expect(PreCallReportSchema.safeParse({ version: 1, coin: COIN }).success).toBe(false);
    expect(PreCallReportSchema.safeParse({ ...makeReport(), dumpedSharePct: 120 }).success).toBe(false);
    expect(PreCallReportSchema.safeParse({ ...makeReport(), coin: 'not-an-address' }).success).toBe(false);
  });
});

describe('PreCallPanel and PreCallView rendering', () => {
  it('renders ready controls without firing any API call on initial render', () => {
    const spy = vi.spyOn(apiModule, 'fetchParsed');
    const html = render(<PreCallPanel coin={COIN} />);
    const plain = text(html);

    expect(spy).not.toHaveBeenCalled();
    expect(plain).toContain('Pre-call check');
    for (const preset of PRECALL_PRESETS) expect(plain).toContain(preset.label);
    for (const win of PRECALL_WINDOWS) expect(plain).toContain(`${win}m`);
    expect(html).toContain('type="datetime-local"');
    expect(plain).toContain('Check');
    expect(html).not.toContain('pc-table');
    expect(html).not.toContain('pc-skel');
    expect(plain).not.toMatch(FORBIDDEN);
  });

  it('renders wallet rows, explorer links, role badges, timing, copy actions, and factual disclaimer', () => {
    const html = render(<PreCallView reply={makeReport()} />);
    const plain = text(html);

    expect(plain).toContain('6 wallets bought $4.10K in the 15 min before 19:00 UTC; 4 sold $3.80K (82% of those tokens) after.');
    expect(html.match(/class="pc-row"/g)).toHaveLength(3);
    expect(html).toContain(`/address/${W(1)}`);
    expect(plain).toContain('Deployer');
    expect(plain).toContain('Bundle');
    expect(plain).toContain('Sniper');
    expect(plain).toContain('$1.50K');
    expect(plain).toContain('8m before');
    expect(plain).toContain('$1.90K');
    expect(plain).toContain('100% sold · 3m after');
    expect(plain).toContain('68.5% sold · 9m after');
    expect(plain).toContain('45s before');
    expect(plain).toContain('No sells');
    expect(html.match(/>Copy<\/button>/g)).toHaveLength(3);
    expect(html).toContain('pc-dumped');
    expect(plain).toContain('Showing top 3 of 6 pre-call buyers by post-call selling.');
    expect(plain).toContain(PRECALL_DISCLAIMER);
    expect(plain).not.toMatch(FORBIDDEN);
  });

  it('shows partial history notice and clean empty/unpriced states without banned claims', () => {
    const partial = text(render(<PreCallView reply={makeReport({ history: { complete: false, since: CALL_TS - 1800 } })} />));
    expect(partial).toContain('Counted since EKO started following this coin (2026-12-06 18:30 UTC).');
    expect(partial).not.toMatch(FORBIDDEN);

    const emptyHtml = render(<PreCallView reply={makeReport({ preBuyers: 0, sellersAfter: 0, dumpedCount: 0, wallets: [] })} />);
    expect(text(emptyHtml)).toContain('No wallets bought in the 15 min before 19:00 UTC.');
    expect(emptyHtml).not.toContain('pc-table');
    expect(text(emptyHtml)).toContain(PRECALL_DISCLAIMER);

    const unpricedHtml = render(<PreCallView reply={makeReport({ unpriced: 'quote_not_converted', preBuyers: 0, wallets: [] })} />);
    expect(text(unpricedHtml)).toContain('does not price');
    expect(unpricedHtml).not.toContain('pc-table');
  });
});
