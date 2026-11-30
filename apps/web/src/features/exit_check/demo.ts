import type { FeatureDemo } from '../../features';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { quotedExitFacts } from '../../mocks/demo/launchpads';
import { MOCK_HEAD_BLOCK } from '../../mocks/head';
import { CHAIN_KEY } from '../../lib/chain';
import { parseAmount, parsePct, type ExitReply } from './model';

/**
 * Data for mock mode (VITE_MOCKS=1 VITE_FLAGS=exit_check VITE_EKO_CHAIN=robinhood), shown in update films once the
 * feature is live, so nothing visible may read as made up. It answers GET /v2/coins/:address/exit-check for the mock
 * radar's coins from each coin's own numbers: its price, its pool's depth (half its liquidity on the quote side, as in a
 * constant-product pool) and its sell tax. A coin marked as a honeypot cannot be sold. long.xyz coins quoted in a token
 * sell into that token (TTWO, WETH, USDG), as on the edge; one whose fee module EKO has not reviewed is not checked. Loaded only in mock mode (features.ts `demo`).
 */

/** A randomly generated address (no one's wallet): the connected wallet in mock mode, holding each coin. */
export const DEMO_HOLDER = '0x8697fc0790b7b86c34d5a1a0794fae8df306669d';
/** ETH in USD for the demo's amounts. */
export const DEMO_ETH_USD = 3150;

/** A small deterministic hash, so each coin's holding is always the same. */
const mix = (s: string) => { let h = 0x811c9dc5; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193); return (h >>> 0) / 4294967296; };
const sig = (x: number) => Number(x.toPrecision(6)), cents = (x: number) => Math.round(x * 100) / 100;
/** A token count as the edge writes it: a plain decimal string. */
const tokenText = (n: number) => n >= 1 ? String(Math.round(n * 100) / 100) : String(Number(n.toPrecision(6)));
const json = (status: number, body: unknown) => ({ status, body });

/** What `wallet` holds of a coin: worth $400 to $2,800 at its price. */
export function demoBalance(coin: string, price: number) { return Math.round((400 + mix(coin) * 2400) / price); }

export function exitAnswer(coin: string, query: URLSearchParams, nowMs = Date.now(), chain = CHAIN_KEY): { status: number; body: unknown } {
  const row = createRadarRows().find(r => r.address.toLowerCase() === coin.toLowerCase()), card = createRadarCard(coin);
  if (!row || !card) return json(404, { error: 'not_found', message: 'EKO does not follow this coin yet.' });
  const base: ExitReply = { version: 1, coin: row.address, symbol: row.symbol, status: 'not_checked', message: '', block: MOCK_HEAD_BLOCK, at: new Date(nowMs).toISOString(), amount: '0' };

  // The amount, checked as the edge checks it.
  const wallet = query.get('wallet'), pctRaw = query.get('pct'), amountRaw = query.get('amount');
  const supply = row.marketCapUsd && row.priceUsd ? row.marketCapUsd / row.priceUsd : Infinity;
  let amount: number, holding: ExitReply['holding'];
  if (wallet !== null || pctRaw !== null) {
    const p = parsePct(pctRaw ?? '');
    if (amountRaw !== null || !wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet) || 'error' in p) return json(400, { error: 'bad_request', message: 'Give a wallet address and a share of its balance from 0.01 to 100.' });
    const balance = demoBalance(row.address, row.priceUsd);
    holding = { wallet: wallet.toLowerCase() as ExitReply['coin'], balance: String(balance), pct: p.pct };
    amount = balance * p.pct / 100;
  } else {
    const a = parseAmount(amountRaw ?? '');
    if ('error' in a) return json(400, { error: 'bad_request', message: 'Enter an amount of tokens, for example 1250 or 0.5.' });
    amount = Number(a.amount);
    if (amount > supply) return json(400, { error: 'bad_request', message: 'That is more than this coin\'s whole supply.' });
  }
  const asked = { amount: tokenText(amount), ...(holding ? { holding } : {}) };
  const notChecked = (reason: NonNullable<ExitReply['reason']>, message: string): ExitReply => ({ ...base, ...asked, status: 'not_checked', reason, message });
  if (chain !== 'robinhood') return json(200, notChecked('not_robinhood', 'Exit checks run on Robinhood Chain only.'));
  const lx = quotedExitFacts(row.address);
  if (lx && !lx.hookReviewed) return json(200, notChecked('unreviewed_hook', 'Not checked: this coin\'s pool runs a hook EKO has not reviewed, so a simulated sell could differ from a real one.'));

  const quote = lx ? { symbol: lx.quote.symbol, kind: lx.quote.kind } : { symbol: 'ETH', kind: 'ETH' as const }, quoteUsd = lx ? lx.quote.usd : DEMO_ETH_USD;
  if (card.tradeability.honeypot) return json(200, { ...base, ...asked, quote, status: 'cannot_sell', why: 'reverted', smallerSells: false, message: 'This coin cannot be sold: the simulated sell reverted.' });
  // A constant-product sell: the quote side holds half the liquidity; the sell tax (or a 1% pool fee) comes off first.
  const valueUsd = amount * row.priceUsd, depthUsd = Math.max(1, (row.liquidityUsd ?? 0) / 2), fee = (card.tradeability.sellTaxPct ?? 1) / 100;
  const smallUsd = 1, net = (usd: number) => usd * (1 - fee), sell = (usd: number) => depthUsd * net(usd) / (depthUsd + net(usd));
  const outUsd = sell(valueUsd), perRef = sell(smallUsd) / smallUsd, perExit = outUsd / valueUsd;
  const pct = (x: number) => Math.round(Math.min(100, Math.max(0, x * 100)) * 100) / 100;
  const reply: ExitReply = { ...base, ...asked, quote, status: 'sellable', message: 'The simulated sell went through.',
    out: { quote: sig(outUsd / quoteUsd), usd: cents(outUsd) }, atPrice: { quote: sig(valueUsd / quoteUsd), usd: cents(valueUsd) },
    priceImpactPct: pct(1 - perExit / perRef), feesPct: pct(1 - perRef), totalPct: pct(1 - perExit) };
  return json(200, reply);
}

export function createExitCheckDemo(now: () => number = () => Date.now()): FeatureDemo {
  return {
    fetch({ method, route, query }) {
      const m = /^\/v2\/coins\/(0x[0-9a-fA-F]{40})\/exit-check$/.exec(route);
      return m && method === 'GET' ? exitAnswer(m[1]!, query, now()) : undefined;
    },
  };
}

export default createExitCheckDemo();
