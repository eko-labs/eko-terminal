import { describe, expect, it } from 'vitest';
import { createApi } from '../../lib/api';
import { createMockTransport } from '../../mocks/transport';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { createConfig } from '../../mocks/responses';
import { demoPositions } from '../../mocks/demo/positions';
import { topTradersAnswer } from './demo';
import { summary, TopTradersSchema, topTradersPath } from './model';

const rows = createRadarRows();
/** Reads as typed in rather than generated: a long run of one character, or a short pattern repeated. */
const patterned = (hex: string) => /(.)\1{4}|(.{2,4})\2{2}/i.test(hex.slice(2));

describe('top traders in mock mode', () => {
  it('serves each radar coin\'s ranking through the mock transport while the flag is on', async () => {
    expect(createConfig('top_traders').flags.top_traders).toBe(true);
    const api = createApi('/v1', createMockTransport({ flags: { top_traders: true } }));
    const r = await api.parse(topTradersPath(rows[0]!.address), TopTradersSchema);
    expect(r.traders).toHaveLength(20);
    expect(summary(r)).toMatch(/^The best wallet made \$[\d.]+K; \d of the top 5 still hold\.$/);
  });

  it('agrees with the coin: its price, its deployer and its supply', () => {
    for (const row of rows) {
      const r = TopTradersSchema.parse(topTradersAnswer(row.address, new URLSearchParams('limit=50')).body), card = createRadarCard(row.address)!;
      expect(Math.abs(r.price!.usd! / row.priceUsd - 1)).toBeLessThan(1e-5);
      expect(r.traders.map(t => t.profit.native)).toEqual([...r.traders.map(t => t.profit.native)].sort((a, b) => b - a));
      const dev = demoPositions(row.address)!.wallets.find(w => w.roles.includes('dev'))!;
      const listed = r.traders.find(t => t.wallet === card.identity.deployer);
      if (listed) expect(listed.heldPct).toBeCloseTo(card.supply.devPct, 3);
      expect(dev.wallet).toBe(card.identity.deployer);
      for (const t of r.traders) {
        expect(t.heldPct).toBeLessThan(100);
        expect(t.profit.usd! - (t.realized.usd! + t.unrealized.usd!)).toBeLessThan(0.02);
        expect(t.wallet).toMatch(/^0x[0-9a-f]{40}$/i);
        if (t.wallet !== card.identity.deployer) expect(patterned(t.wallet)).toBe(false);
      }
      expect(r.transferOnly).toBeGreaterThanOrEqual(3);
    }
  });

  it('marks the deployer, snipers and bundles among the first rows of a busy coin', () => {
    const r = TopTradersSchema.parse(topTradersAnswer(rows[0]!.address, new URLSearchParams()).body);
    const roles = new Set(r.traders.flatMap(t => t.roles));
    expect([...roles].sort()).toEqual(['bundle', 'dev', 'sniper']);
    expect(topTradersAnswer('0x1111111111111111111111111111111111111111', new URLSearchParams()).status).toBe(404);
    expect(topTradersAnswer(rows[0]!.address, new URLSearchParams('limit=0')).status).toBe(400);
  });
});
