import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { coinLedger } from '../../mocks/demo/ledger';
import { coinView, demoAlerts } from './demo';

afterEach(() => vi.unstubAllEnvs());
const near = (a: number, b: number, d = 0.01) => Math.abs(a - b) <= d;
/** Every demo coin: the radar's own, then the long.xyz coins that show with more_launchpads on. */
function eachCoin(check: (address: string) => void) {
  for (const row of createRadarRows()) check(row.address);
  vi.stubEnv('VITE_FLAGS', 'more_launchpads');
  for (const row of createRadarRows().slice(30)) check(row.address);
}

describe('dev sells in mock mode agree with the coin\'s shared record', () => {
  it('lists the deployer\'s own sells, as the record and the Supply panel say', () => eachCoin(address => {
    const card = createRadarCard(address)!, ledger = coinLedger(address)!, s = card.supply, sym = card.identity.symbol.text, devSells = ledger.dev.sells.length;
    const sells = coinView(address), devRows = sells.rows.filter(r => r.roles.includes('dev'));
    expect(sells.dev.sells).toBe(devSells);
    expect(near(sells.dev.soldShare * 100, ledger.dev.soldPct, 1e-6), `${sym} dev sells sold`).toBe(true);
    expect(devRows).toHaveLength(devSells);
    if (devRows[0]) expect(near(devRows[0].heldShare * 100, s.devPct, 1e-6), `${sym} dev held after its last sell`).toBe(true);
  }));
  it('FROG: two dev sells, as its verdict and launch say', () => {
    const frog = createRadarRows().find(r => r.symbol.text === 'FROG')!;
    expect(coinView(frog.address).dev).toMatchObject({ sells: 2 });
  });
  it('the account\'s recent dev sell alerts are those coins\' own sells', () => {
    for (const a of demoAlerts()) expect(coinView(a.coin!).rows.some(r => r.wallet === a.wallet), a.title).toBe(true);
  });
});
