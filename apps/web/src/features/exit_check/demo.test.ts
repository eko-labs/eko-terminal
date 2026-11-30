import { describe, expect, it } from 'vitest';
import { createApi } from '../../lib/api';
import { CHAIN_KEY } from '../../lib/chain';
import { createMockTransport } from '../../mocks/transport';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { createConfig } from '../../mocks/responses';
import { DEMO_ETH_USD, DEMO_HOLDER, demoBalance, exitAnswer } from './demo';
import { ExitReplySchema, exitPath, REASON_TEXT, type ExitReply } from './model';

const on = { exit_check: true };
const rows = createRadarRows();
const bySymbol = (s: string) => rows.find(r => r.symbol.text === s)!;
const ask = (coin: string, q: string) => {
  const a = exitAnswer(coin, new URLSearchParams(q), Date.parse('2026-11-20T12:00:00Z'), 'robinhood');
  return { status: a.status, body: a.status === 200 ? ExitReplySchema.parse(a.body) : a.body as { error: string } };
};
/** No four-character run of hex shows up twice: an address that reads as typed in, not generated, would. */
const patterned = (hex: string) => { const h = hex.slice(2).toLowerCase(); for (let i = 0; i + 4 <= h.length; i++) if (h.indexOf(h.slice(i, i + 4), i + 1) >= 0) return true; return false; };

describe('exit check in mock mode', () => {
  it('serves a realistic sell for a coin on the radar, through the mock transport, while the flag is on', async () => {
    expect(createConfig('exit_check').flags.exit_check).toBe(true);
    const api = createApi('/v1', createMockTransport({ flags: on })), tide = bySymbol('TIDE');
    const r = await api.parse(exitPath(tide.address, { kind: 'tokens', amount: '250000' }), ExitReplySchema);
    expect(r.symbol.text).toBe('TIDE');
    if (CHAIN_KEY !== 'robinhood') { expect(r).toMatchObject({ status: 'not_checked', reason: 'not_robinhood' }); return; }
    expect(r.status).toBe('sellable');
  });

  it('prices the sell from the coin\'s own numbers: worth at its price, less depth and its sell tax', () => {
    const tide = bySymbol('TIDE'), card = createRadarCard(tide.address)!;
    const { body: r } = ask(tide.address, 'amount=250000') as { body: ExitReply };
    expect(r).toMatchObject({ status: 'sellable', amount: '250000', quote: { symbol: 'ETH', kind: 'ETH' }, block: expect.any(Number) });
    const worth = 250_000 * tide.priceUsd;
    expect(r.atPrice!.usd).toBeCloseTo(worth, 1);
    expect(r.atPrice!.quote).toBeCloseTo(worth / DEMO_ETH_USD, 4);
    expect(r.feesPct).toBeCloseTo(card.tradeability.sellTaxPct ?? 1, 1);
    expect(r.out!.usd!).toBeLessThan(worth);
    expect(r.priceImpactPct!).toBeGreaterThan(0);
    // A bigger sell moves the price more.
    const big = ask(tide.address, 'amount=25000000').body as ExitReply;
    expect(big.priceImpactPct!).toBeGreaterThan(r.priceImpactPct!);
    expect(big.totalPct!).toBeGreaterThan(r.totalPct!);
  });

  it('sells a share of the connected wallet\'s holding, worth a few hundred to a few thousand dollars', () => {
    const kite = bySymbol('KITE'), balance = demoBalance(kite.address, kite.priceUsd);
    expect(balance * kite.priceUsd).toBeGreaterThanOrEqual(399); expect(balance * kite.priceUsd).toBeLessThanOrEqual(2801);
    const r = ask(kite.address, `wallet=${DEMO_HOLDER}&pct=50`).body as ExitReply;
    expect(r).toMatchObject({ status: 'sellable', holding: { wallet: DEMO_HOLDER, balance: String(balance), pct: 50 } });
    expect(Number(r.amount)).toBeCloseTo(balance / 2, 0);
  });

  it('cannot sell a coin marked as a honeypot', () => {
    const moth = bySymbol('MOTH');
    expect(ask(moth.address, 'amount=1000').body).toMatchObject({ status: 'cannot_sell', smallerSells: false });
  });

  it('refuses what the edge refuses', () => {
    const tide = bySymbol('TIDE');
    for (const q of ['amount=abc', 'amount=0', `amount=5&wallet=${DEMO_HOLDER}&pct=5`, `wallet=${DEMO_HOLDER}&pct=0`, 'pct=10', 'amount=1000000000000000']) expect(ask(tide.address, q).status, q).toBe(400);
    expect(ask('0x2f40c8a7d1e95b36f04c7e12a9d8b5c3e61f07a4', 'amount=5').status).toBe(404);
  });

  it('shows nothing that reads as made up: no placeholder words, no patterned addresses', () => {
    expect(patterned(DEMO_HOLDER)).toBe(false);
    for (const row of rows) {
      const r = ask(row.address, `wallet=${DEMO_HOLDER}&pct=100`);
      expect(r.status).toBe(200);
      const body = r.body as ExitReply, visible = [body.message, body.symbol.text, body.reason ? REASON_TEXT[body.reason] : ''];
      for (const t of visible) expect(t).not.toMatch(/mock|demo|example|sample|test|fake|fixture/i);
    }
  });

  it('serves nothing for the feature while its flag is off', async () => {
    const api = createApi('/v1', createMockTransport({ flags: {} }));
    await expect(api.request(exitPath(bySymbol('TIDE').address, { kind: 'tokens', amount: '5' }))).rejects.toMatchObject({ status: 404 });
  });
});
