import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { coinLedger } from '../../mocks/demo/ledger';
import { demoPositions } from '../../mocks/demo/positions';
import { topTradersAnswer } from './demo';
import { TopTradersSchema } from './model';

afterEach(() => vi.unstubAllEnvs());
const near = (a: number, b: number, d = 0.01) => Math.abs(a - b) <= d;
/** Every demo coin: the radar's own, then the long.xyz coins that show with more_launchpads on. */
function eachCoin(check: (address: string) => void) {
  for (const row of createRadarRows()) check(row.address);
  vi.stubEnv('VITE_FLAGS', 'more_launchpads');
  for (const row of createRadarRows().slice(30)) check(row.address);
}

describe('top traders in mock mode agree with the coin\'s shared record', () => {
  it('shows the deployer as the Supply panel and the record do', () => eachCoin(address => {
    const card = createRadarCard(address)!, ledger = coinLedger(address)!, s = card.supply, sym = card.identity.symbol.text;
    const book = demoPositions(address)!, share = (tokens: number) => tokens / book.supply * 100, dev = book.wallets.find(w => w.roles.includes('dev'))!;
    expect(near(share(dev.balance), s.devPct, 1e-6), `${sym} positions dev held`).toBe(true);
    expect(near(share(dev.sold), ledger.dev.soldPct, 1e-6), `${sym} positions dev sold`).toBe(true);
    expect(dev.sells).toBe(ledger.dev.sells.length);
    expect(near(book.wallets.filter(w => w.roles.includes('bundle')).reduce((n, w) => n + share(w.balance), 0), s.bundlesHeldPct, 1e-6)).toBe(true);
    const traders = TopTradersSchema.parse(topTradersAnswer(address, new URLSearchParams('limit=50')).body), devRow = traders.traders.find(t => t.wallet === ledger.deployer);
    if (devRow) { expect(near(devRow.heldPct, s.devPct, 0.001)).toBe(true); expect(devRow.sells).toBe(ledger.dev.sells.length); }
  }));
});
