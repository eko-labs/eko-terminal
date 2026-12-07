import type { FeatureDemo } from '../../features';
import { demoPositions, demoProfit } from '../../mocks/demo/positions';
import { MOCK_HEAD_BLOCK } from '../../mocks/head';
import { CHAIN_KEY } from '../../lib/chain';
import type { TopTraders, Trader } from './model';

/**
 * Data for mock mode (VITE_MOCKS=1 VITE_FLAGS=top_traders), shown in update films once the feature is live, so nothing
 * visible may read as made up. It answers GET /v2/coins/:address/top-traders for the mock radar's coins from the shared
 * offline positions (mocks/demo/positions.ts): each coin's own chart prices, supply and Supply panel shares, with the
 * deployer, launch snipers and bundles marked as the edge marks them. Loaded only in mock mode (features.ts `demo`).
 */
const json = (status: number, body: unknown) => ({ status, body });
const cents = (x: number) => Math.round(x * 100) / 100, sig = (x: number) => Number(x.toPrecision(6));

export function topTradersAnswer(coin: string, query: URLSearchParams): { status: number; body: unknown } {
  const book = demoPositions(coin);
  if (!book) return json(404, { error: 'not_found', message: 'EKO does not follow this coin yet.' });
  const limit = query.get('limit') === null ? 20 : Number(query.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return json(400, { error: 'bad_request', message: 'Ask for 1 to 50 traders.' });
  const amount = (usd: number) => ({ native: sig(usd / book.nativeUsd), usd: cents(usd) });
  const buyers = book.wallets.filter(w => w.buys > 0);
  const traders: Trader[] = buyers.map(p => ({ p, total: demoProfit(p, book.priceUsd) })).sort((a, b) => b.total - a.total).slice(0, limit).map(({ p, total }, i) => {
    const unrealized = p.costed * book.priceUsd - p.costUsd;
    return { wallet: p.wallet as Trader['wallet'], rank: i + 1, roles: [...p.roles].sort((a, b) => ['dev', 'bundle', 'sniper'].indexOf(a) - ['dev', 'bundle', 'sniper'].indexOf(b)),
      profit: amount(total), realized: amount(p.realizedUsd), unrealized: amount(unrealized), spent: amount(p.spentUsd), received: amount(p.receivedUsd),
      firstBuySec: p.firstBuySec!, firstBuyTs: book.launchTs + p.firstBuySec!, buys: p.buys, sells: p.sells,
      holds: p.balance > 0, heldPct: Math.round(p.balance / book.supply * 1e6) / 1e4, receivedTokens: p.transferredIn > 0, sentTokens: p.transferredOut > 0 };
  });
  const reply: TopTraders = { version: 2, coin: book.coin as TopTraders['coin'], asOfBlock: MOCK_HEAD_BLOCK, native: CHAIN_KEY === 'robinhood' ? 'ETH' : 'HYPE', launchTs: book.launchTs,
    history: { complete: true, since: book.launchTs }, price: { native: sig(book.priceUsd / book.nativeUsd), usd: sig(book.priceUsd) }, nativeUsd: book.nativeUsd,
    traders, buyers: buyers.length, transferOnly: book.wallets.filter(w => w.buys === 0 && w.transferredIn > 0).length };
  return json(200, reply);
}

export function createTopTradersDemo(): FeatureDemo {
  return {
    fetch({ method, route, query }) {
      const m = /^\/v2\/coins\/(0x[0-9a-fA-F]{40})\/top-traders$/.exec(route);
      return m && method === 'GET' ? topTradersAnswer(m[1]!, query) : undefined;
    },
  };
}

export default createTopTradersDemo();
