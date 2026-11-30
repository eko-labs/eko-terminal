import { z } from 'zod';
import { AddressSchema, UntrustedSchema } from '@eko/shared';

/** Mirrors apps/edge/src/features/exit_check: GET /v2/coins/:address/exit-check. */
export const REASONS = ['not_robinhood', 'pending', 'unreviewed_hook', 'no_route', 'no_price', 'balance_unknown', 'not_held', 'sim_failed'] as const;
export type Reason = (typeof REASONS)[number];
const Amounts = z.object({ quote: z.number().nonnegative(), usd: z.number().nonnegative().nullable() });
export const ExitReplySchema = z.object({
  version: z.literal(1), coin: AddressSchema, symbol: UntrustedSchema,
  status: z.enum(['sellable', 'cannot_sell', 'not_checked']),
  reason: z.enum(REASONS).optional(), message: z.string(),
  block: z.number().int().nullable(), at: z.string(), amount: z.string(),
  holding: z.object({ wallet: AddressSchema, balance: z.string(), pct: z.number() }).optional(),
  quote: z.object({ symbol: z.string().max(16), kind: z.enum(['ETH', 'USDG', 'stock_token']) }).optional(),
  out: Amounts.optional(), atPrice: Amounts.optional(),
  priceImpactPct: z.number().min(0).max(100).nullable().optional(), feesPct: z.number().min(0).max(100).nullable().optional(),
  totalPct: z.number().min(0).max(100).optional(), why: z.enum(['reverted', 'no_liquidity', 'pool_limit']).optional(), smallerSells: z.boolean().optional(),
});
export type ExitReply = z.infer<typeof ExitReplySchema>;

/** What to sell: a number of tokens, or a share of the connected wallet's balance. */
export type ExitAsk = { kind: 'tokens'; amount: string } | { kind: 'pct'; wallet: string; pct: number };
export const PCT_CHOICES = [25, 50, 100] as const;

/** A typed amount, commas and spaces allowed; returns it as the API takes it, or an error to show. */
export function parseAmount(raw: string): { amount: string } | { error: string } {
  const value = raw.replace(/[,\s_]/g, '');
  if (!/^\d{1,30}(\.\d{1,36})?$/.test(value) || !/[1-9]/.test(value)) return { error: 'Enter an amount of tokens, for example 1250 or 0.5.' };
  return { amount: value };
}
/** A share typed in: 0.01 to 100. */
export function parsePct(raw: string): { pct: number } | { error: string } {
  const value = raw.trim().replace(/%$/, ''), pct = Number(value);
  return /^\d{1,3}(\.\d{1,2})?$/.test(value) && pct > 0 && pct <= 100 ? { pct } : { error: 'Enter a share of your balance from 0.01 to 100.' };
}
export function exitPath(coin: string, ask: ExitAsk) {
  const q = ask.kind === 'tokens' ? `amount=${encodeURIComponent(ask.amount)}` : `wallet=${encodeURIComponent(ask.wallet)}&pct=${ask.pct}`;
  return `/v2/coins/${encodeURIComponent(coin)}/exit-check?${q}`;
}

/** Why a sell was not checked, in the terminal's words. */
export const REASON_TEXT: Record<Reason, string> = {
  not_robinhood: 'Exit checks run on Robinhood Chain only.',
  pending: 'EKO is still checking this coin. Try again in a minute.',
  unreviewed_hook: 'This coin\'s pool runs a hook EKO has not reviewed. A hook can change what a sell returns, so a simulated sell would say nothing.',
  no_route: 'EKO has no sell route for this coin right now.',
  no_price: 'This coin has no price yet.',
  balance_unknown: 'EKO cannot simulate holding this coin.',
  not_held: 'Your wallet holds none of this coin.',
  sim_failed: 'The simulation could not run right now. Try again in a minute.',
};

/** Token counts: whole numbers with separators, small ones to four significant digits. */
export function formatTokens(value: string | number): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (n >= 1000) return Math.round(n).toLocaleString('en-US');
  return n >= 1 ? String(Number(n.toFixed(2))) : String(Number(n.toPrecision(4)));
}
/** An amount of the quote: 0.8421 ETH, 1,240.5 USDG. */
export function formatQuote(n: number, symbol: string): string {
  const text = n >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 1 }) : n >= 1 ? String(Number(n.toFixed(4))) : n > 0 ? String(Number(n.toPrecision(4))) : '0';
  return `${text} ${symbol}`;
}
export function formatUsdApprox(usd: number): string {
  return usd >= 100 ? `$${Math.round(usd).toLocaleString('en-US')}` : `$${usd.toFixed(2)}`;
}
export const formatPct = (pct: number) => `${pct >= 10 ? pct.toFixed(1) : pct.toFixed(2)}%`;
