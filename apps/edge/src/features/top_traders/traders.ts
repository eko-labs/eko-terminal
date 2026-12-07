import { getAddress, type Address } from 'viem';
import { launchGroups } from '../../bundles.js';
import { findSnipers } from '../../snipers.js';
import { profitAt, type Position, type Positions } from '../../positions.js';
import type { CoinState } from '../../tracker.js';

/**
 * Top traders on one coin: the wallets that made the most on it, from the coin's positions (positions.ts). Profit is
 * what a wallet's sells returned beyond the cost of the bought tokens they sold, plus what the bought tokens it still
 * holds are worth at the price now, less their cost. Pure.
 *
 * Only wallets that bought are ranked: a wallet that only received tokens by transfer has no known cost, so its profit
 * cannot be told. Each ranked wallet says what it is, as the coin's own transfers show it: the deployer, a launch sniper
 * (snipers.ts), a bundle wallet (bundles.ts: bought in one transaction with others, or passed tokens between them).
 */
export type TraderRole = 'dev' | 'sniper' | 'bundle';
/** As the wallet tags list them. */
export const ROLE_ORDER: readonly TraderRole[] = ['dev', 'bundle', 'sniper'];
export interface Trader {
  wallet: Address; rank: number; roles: TraderRole[];
  /** Native (the chain's coin) and USD; USD is null without the native coin's price. */
  profit: Amount; realized: Amount; unrealized: Amount; spent: Amount; received: Amount;
  /** Its first buy: seconds after launch, and when. */
  firstBuySec: number; firstBuyTs: number;
  buys: number; sells: number;
  /** Still holds the coin, and its share of total supply (%). */
  holds: boolean; heldPct: number;
  /** Some of its tokens came by plain transfer (no known cost: left out of its profit), or it sent tokens away. */
  receivedTokens: boolean; sentTokens: boolean;
}
export interface Amount { native: number; usd: number | null }
export interface TopTraders { traders: Trader[]; buyers: number; transferOnly: number }

export interface TraderOptions {
  excluded: readonly Address[];
  sniperBlocks: number;
  bundle: { firstBlocks: number; minWallets: number };
  publicRouters?: readonly string[];
  nativeUsd: number | null;
  limit: number;
}

const sig = (n: number) => Number(n.toPrecision(6));
const amount = (native: number, usd: number | null): Amount => ({ native: sig(native), usd: usd === null ? null : Math.round(native * usd * 100) / 100 });

export function topTraders(coin: CoinState, book: Positions, o: TraderOptions): TopTraders {
  const bought = book.wallets.filter(w => w.buys > 0);
  const transferOnly = book.wallets.filter(w => w.buys === 0 && w.transferredIn > 0n).length;
  if (book.price === null) return { traders: [], buyers: bought.length, transferOnly };
  const price = book.price;

  const roles = new Map<string, TraderRole[]>();
  const role = (w: string, r: TraderRole) => { const list = roles.get(w.toLowerCase()) ?? []; if (!list.includes(r)) list.push(r); roles.set(w.toLowerCase(), list); };
  role(coin.creator, 'dev');
  for (const s of findSnipers(coin, [...o.excluded], {}, o.sniperBlocks)) role(s.wallet, 'sniper');
  const groups = launchGroups(coin, { excluded: o.excluded, firstBlocks: o.bundle.firstBlocks, minWallets: o.bundle.minWallets, ...(o.publicRouters ? { publicRouters: o.publicRouters } : {}) });
  for (const b of groups.bundles) for (const w of b.wallets) if (w !== coin.creator.toLowerCase()) role(w, 'bundle');

  for (const list of roles.values()) list.sort((a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b));
  const supply = coin.supply > 0n ? coin.supply : 1n;
  const scored = bought.map(p => ({ p, ...profitAt(p, price, book.decimals) })).sort((a, b) => b.total - a.total || (a.p.firstBuy!.ts - b.p.firstBuy!.ts));
  const traders = scored.slice(0, o.limit).map(({ p, realized, unrealized, total }, i): Trader => ({
    wallet: getAddress(p.wallet), rank: i + 1, roles: roles.get(p.wallet) ?? [],
    profit: amount(total, o.nativeUsd), realized: amount(realized, o.nativeUsd), unrealized: amount(unrealized, o.nativeUsd),
    spent: amount(p.spent, o.nativeUsd), received: amount(p.received, o.nativeUsd),
    firstBuySec: Math.max(0, p.firstBuy!.ts - coin.ts), firstBuyTs: p.firstBuy!.ts, buys: p.buys, sells: p.sells,
    holds: p.balance > 0n, heldPct: heldPct(p, supply), receivedTokens: p.transferredIn > 0n, sentTokens: p.transferredOut > 0n,
  }));
  return { traders, buyers: bought.length, transferOnly };
}

/** Share of total supply in %, to four places (as holders.ts measures shares). */
const heldPct = (p: Position, supply: bigint) => Number((p.balance * 1_000_000n) / supply) / 10_000;
