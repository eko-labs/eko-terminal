import { z } from 'zod';
import { AddressSchema } from '@eko/shared';
import { formatCompactUsd } from '../../lib/format';

/** Mirrors apps/edge/src/features/top_traders: GET /v2/coins/:address/top-traders. */
export const ROLES = ['dev', 'sniper', 'bundle'] as const;
export type Role = (typeof ROLES)[number];
const Amount = z.object({ native: z.number(), usd: z.number().nullable() });
export const TraderSchema = z.object({
  wallet: AddressSchema, rank: z.number().int().positive(), roles: z.array(z.enum(ROLES)),
  profit: Amount, realized: Amount, unrealized: Amount, spent: Amount, received: Amount,
  firstBuySec: z.number().nonnegative(), firstBuyTs: z.number(), buys: z.number().int().nonnegative(), sells: z.number().int().nonnegative(),
  holds: z.boolean(), heldPct: z.number().min(0).max(100), receivedTokens: z.boolean(), sentTokens: z.boolean(),
});
export type Trader = z.infer<typeof TraderSchema>;
export const TopTradersSchema = z.object({
  version: z.literal(2), coin: AddressSchema, asOfBlock: z.number(), native: z.string().max(8), launchTs: z.number(),
  history: z.object({ complete: z.boolean(), since: z.number() }),
  price: z.object({ native: z.number(), usd: z.number().nullable() }).nullable(),
  unpriced: z.enum(['quote_not_converted', 'no_price']).optional(), nativeUsd: z.number().nullable(),
  traders: z.array(TraderSchema), buyers: z.number().int().nonnegative(), transferOnly: z.number().int().nonnegative(),
});
export type TopTraders = z.infer<typeof TopTradersSchema>;

/** Rows shown before "Show 20", and how many the page asks for. */
export const FIRST_ROWS = 5, ALL_ROWS = 20;
export const topTradersPath = (coin: string) => `/v2/coins/${coin}/top-traders?limit=${ALL_ROWS}`;

export const ROLE_WORD: Record<Role, string> = { dev: 'Deployer', sniper: 'Sniper', bundle: 'Bundle' };
export const ROLE_TITLE: Record<Role, string> = {
  dev: 'Deployed this coin',
  sniper: 'Bought in the launch\'s first blocks',
  bundle: 'Bought in one transaction with other wallets, or passed tokens between them',
};
export const UNPRICED_TEXT: Record<NonNullable<TopTraders['unpriced']>, string> = {
  quote_not_converted: 'Not ranked: this coin trades against a token EKO does not price, so profits cannot be measured.',
  no_price: 'Not ranked yet: this coin has no trades to price it from.',
};

/** An amount in USD, or in the native coin when its USD price is not known. Signed for profit. */
export function money(a: { native: number; usd: number | null }, native: string, signed = false): string {
  const sign = signed && (a.usd ?? a.native) > 0 ? '+' : '';
  if (a.usd !== null) return `${sign}${formatCompactUsd(a.usd)}`;
  const n = Math.abs(a.native) >= 100 ? Math.round(a.native).toLocaleString('en-US') : String(Number(a.native.toPrecision(3)));
  return `${sign}${n} ${native}`;
}

/** When a wallet first bought, as time after launch: "at launch", "4 s", "12 min", "3.5 h", "2 d". */
export function afterLaunch(sec: number): string {
  if (sec < 1) return 'at launch';
  if (sec < 60) return `${Math.round(sec)} s after launch`;
  if (sec < 3600) return `${Math.round(sec / 60)} min after launch`;
  if (sec < 86_400) return `${Math.round(sec / 360) / 10} h after launch`;
  return `${Math.round(sec / 8640) / 10} d after launch`;
}

/** A share of supply: two decimals, "<0.01%" for dust. */
export const supplyPct = (pct: number) => pct > 0 && pct < 0.01 ? '<0.01%' : `${pct.toFixed(2)}%`;

/** The section's first line: the best wallet's profit, and how many of the top five still hold. */
export function summary(r: TopTraders): string {
  const best = r.traders[0];
  if (!best) return r.buyers ? 'No wallet has a profit to rank yet.' : 'No one has bought this coin yet.';
  const top = r.traders.slice(0, FIRST_ROWS), holding = top.filter(t => t.holds).length;
  const made = best.profit.native > 0 ? `The best wallet made ${money(best.profit, r.native).replace(/^\+/, '')}` : `No wallet is up on this coin; the best is at ${money(best.profit, r.native)}`;
  return `${made}; ${holding} of the top ${top.length} still ${holding === 1 && top.length === 1 ? 'holds' : 'hold'}.`;
}

export interface PnlSplit {
  realized: { native: number; usd: number | null };
  unrealized: { native: number; usd: number | null };
  cashedSharePct: number | null;
  cashedOutCount: number;
  paperOnlyCount: number;
}

const cleanZero = (n: number) => (n === 0 ? 0 : n);
const roundUsd = (n: number) => cleanZero(Math.round(n * 100) / 100);

/** Sum realized ("cashed out") and unrealized ("on paper") P&L across the given traders. Pure. */
export function pnlSplit(traders: readonly Trader[], limit?: number): PnlSplit {
  const slice = limit === undefined ? traders : traders.slice(0, limit);
  const hasUsd = slice.length > 0 && slice.every(t => t.realized.usd !== null && t.unrealized.usd !== null);
  let realizedNative = 0, unrealizedNative = 0, realizedUsd = 0, unrealizedUsd = 0;
  let cashedOutCount = 0, paperOnlyCount = 0;
  for (const t of slice) {
    realizedNative += t.realized.native;
    unrealizedNative += t.unrealized.native;
    if (hasUsd) {
      realizedUsd += t.realized.usd!;
      unrealizedUsd += t.unrealized.usd!;
    }
    if (t.realized.native > 0) cashedOutCount++;
    else if (t.unrealized.native > 0) paperOnlyCount++;
  }
  const rNative = cleanZero(realizedNative), uNative = cleanZero(unrealizedNative);
  const cashedSharePct = rNative > 0 && uNative > 0 ? Math.round((rNative / (rNative + uNative)) * 100) : null;
  return {
    realized: { native: rNative, usd: hasUsd ? roundUsd(realizedUsd) : null },
    unrealized: { native: uNative, usd: hasUsd ? roundUsd(unrealizedUsd) : null },
    cashedSharePct,
    cashedOutCount,
    paperOnlyCount,
  };
}

/**
 * Following a wallet when the wallet tracker is on, by its own ways (apps/web/src/features/wallet_tracker): signed in,
 * its API; signed out, the short list it keeps in this browser. Nothing is imported from that feature, so this one
 * works the same with it off (the Follow button is then a Copy button).
 */
export const TRACKED_KEY = 'eko.trackedWallets.v1', TRACKED_IN_BROWSER = 3;
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const browserStore = (): Store | null => { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; } };

/** Add a wallet to the browser's tracked list (signed out). */
export function followInBrowser(wallet: string, store: Store | null = browserStore()): 'added' | 'already' | { error: string } {
  const w = wallet.toLowerCase();
  let list: { wallet: string; nickname: string }[] = [];
  try {
    const raw = JSON.parse(store?.getItem(TRACKED_KEY) ?? '[]') as unknown;
    if (Array.isArray(raw)) list = raw.filter((x): x is { wallet: string; nickname: string } => !!x && typeof x.wallet === 'string' && typeof x.nickname === 'string');
  } catch { list = []; }
  if (list.some(x => x.wallet.toLowerCase() === w)) return 'already';
  if (list.length >= TRACKED_IN_BROWSER) return { error: `Without signing in you can track ${TRACKED_IN_BROWSER} wallets. Connect your wallet to track more.` };
  try { store?.setItem(TRACKED_KEY, JSON.stringify([{ wallet: w, nickname: '' }, ...list].slice(0, TRACKED_IN_BROWSER))); } catch { return { error: 'Could not save the wallet in this browser.' }; }
  return 'added';
}
