import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import type { ElysiumRegistry } from '@eko/chain';
import { TradeQuoteRequestSchema, type GuardCheck, type TradeOrder, type TradeQuote, type TradeQuoteRequest, type UnsignedTx } from '@eko/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Assessment } from './assess.js';
import type { CoinState, Rpc } from './tracker.js';
import { chainOf } from './chains/elysium/index.js';
import type { ChainAdapter, SwapReceipt, TradeRoute } from './chains/types.js';
import { limiter } from './accounts.js';
import { assertStorage } from './storage-guard.js';

export { buildSwap, MSG_SENDER, universalRouterAbi, v4QuoterAbi } from './chains/elysium/trade.js';

/**
 * Wallet trading, no custody and no fee: EKO quotes a coin it follows on the chain's route (ChainAdapter.trade: a v4
 * pool through the Universal Router on Elysium; a Pons curve or its v4 pool on Robinhood Chain), builds the call for the
 * user's own wallet to sign, and simulates that exact call from that wallet before handing it over. A call that would
 * revert, or pay less than the minimum, is never returned. Every transaction carries the deployment's chain id.
 */
const erc20Abi = parseAbi(['function allowance(address owner, address spender) view returns (uint256)', 'function balanceOf(address owner) view returns (uint256)']);
const permit2Abi = parseAbi(['function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)']);
/** Gas a quote prices when the route's quoter gives no estimate of its own (on top of the 120,000 every quote adds). */
const DEFAULT_SWAP_GAS = 180_000n;

export interface TradeDeps {
  db: DatabaseSync; rpc: Rpc;
  /** The deployment's chain (its trade venue, chain id and text); a bare Elysium registry means Elysium. */
  chain: ChainAdapter | ElysiumRegistry;
  /** Receipt checks run on their own reserved slice, so a flood of quotes cannot hold settlement back. Defaults to `rpc`. */
  receiptRpc?: Rpc;
  coin: (address: string) => CoinState | undefined;
  /** A fresh check for the coin (pool key, verdict, probe); undefined when it cannot be checked now. */
  assess: (coin: CoinState) => Promise<Assessment | undefined>;
  /** The native coin in USD (HYPE on Elysium, ETH on Robinhood Chain). */
  hypeUsd: () => number | null;
  maxTradeUsd: number;
  now?: () => number;
  onOrder?: (accountId: string, order: TradeOrder) => void;
  /** Optional overrides for signed-out quote throttling and RPC sub-budgeting (tests). */
  anonLimits?: { perIpPerMin?: number; perMin?: number; rpcPerMin?: number; rpcInFlight?: number };
}

interface StoredQuote { quote: TradeQuote; route: TradeRoute; amountIn: bigint; minOut: bigint; at: number }
const QUOTE_TTL_MS = 30_000;
/** Settled orders kept per account, and quotes per minute per address (each quote is two paid-lane RPC reads). */
export const ORDERS_KEPT = 500, QUOTES_PER_MIN = 60;
/** Orders per minute per account and per address (each new one is a paid-lane simulation), and orders in flight per account. */
export const ORDERS_PER_MIN = 20, ORDERS_PER_MIN_PER_ADDRESS = 60, MAX_IN_FLIGHT = 10;
/** Trading's whole share of the paid RPC lane: calls a minute and in flight, for every route and agent together. */
export const TRADE_RPC_PER_MIN = 800, TRADE_RPC_IN_FLIGHT = 24;
/** Quotes from signed-out clients, all together, a minute: they share a slice of trading's budget, never all of it.
 *  Identical signed-out requests share one quote for ANON_QUOTE_SHARE_MS (most visitors look at the default amount), so
 *  this counts distinct coin, side and amount combinations, not visitors. */
export const ANON_QUOTES_PER_MIN = 80, ANON_QUOTES_PER_IP_MIN = 20, ANON_QUOTE_SHARE_MS = 4000;
/** Signed-out quotes' sub-budget of trading's RPC: strictly smaller than TRADE_RPC_*, so anonymous traffic cannot
 *  starve signed-in quotes or order simulations. */
export const ANON_RPC_PER_MIN = 200, ANON_RPC_IN_FLIGHT = 8;

/**
 * Trading's own budget on the shared RPC: quotes, order simulations and receipt checks from every route (web, MCP)
 * together make at most `perMin` calls a minute and `inFlight` at once, so no number of accounts or agents can starve the
 * tracker and safety checks that share the lane. Past it, trading answers 429 "busy" instead of queueing.
 */
export const tradeRpc = (rpc: Rpc, limits: { perMin?: number; inFlight?: number } = {}): Rpc =>
  budgetedRpc(rpc, { perMin: limits.perMin ?? TRADE_RPC_PER_MIN, inFlight: limits.inFlight ?? TRADE_RPC_IN_FLIGHT });
/** A capped slice of a shared RPC: at most `perMin` calls a minute and `inFlight` at once; past it, a 429 "busy" error. */
export function budgetedRpc(rpc: Rpc, limits: { perMin: number; inFlight: number }): Rpc {
  const total = limiter(limits.perMin, 60_000), max = limits.inFlight;
  let inFlight = 0;
  return {
    async request(input) {
      if (inFlight >= max || !total('all')) throw Object.assign(new Error('Trading is busy right now. Try again in a moment.'), { code: 'rate_limited', status: 429 });
      inFlight++;
      try { return await rpc.request(input); } finally { inFlight--; }
    },
  };
}
const hex = (n: bigint) => `0x${n.toString(16)}`;

export class Trading {
  private readonly quotes = new Map<string, StoredQuote>();
  // Per wallet and per account (web or agent, `agent:<id>`): the same limits whichever route asks.
  private readonly quoteLimit = limiter(QUOTES_PER_MIN, 60_000);
  private readonly orderLimit = limiter(ORDERS_PER_MIN, 60_000);
  private readonly anonQuotes: ReturnType<typeof limiter>;
  private readonly anonIpQuotes: ReturnType<typeof limiter>;
  private readonly anonRpc: Rpc;
  readonly chain: ChainAdapter;
  /** What the wallet calls and approves, for the public config. */
  readonly routers: Address[]; readonly spenders: Address[]; readonly permit2: Address;
  constructor(private readonly d: TradeDeps) {
    this.anonQuotes = limiter(d.anonLimits?.perMin ?? ANON_QUOTES_PER_MIN, 60_000);
    this.anonIpQuotes = limiter(d.anonLimits?.perIpPerMin ?? ANON_QUOTES_PER_IP_MIN, 60_000);
    this.anonRpc = budgetedRpc(d.rpc, {
      perMin: d.anonLimits?.rpcPerMin ?? ANON_RPC_PER_MIN,
      inFlight: d.anonLimits?.rpcInFlight ?? ANON_RPC_IN_FLIGHT,
    });
    this.chain = chainOf(d.chain);
    ({ routers: this.routers, spenders: this.spenders, permit2: this.permit2 } = this.chain.trade);
    d.db.exec(`CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, wallet TEXT NOT NULL, quote_id TEXT NOT NULL, idem TEXT NOT NULL,
      coin TEXT NOT NULL, side TEXT NOT NULL, amount_in TEXT NOT NULL, min_out TEXT NOT NULL, status TEXT NOT NULL, tx_hash TEXT, filled_in TEXT, filled_out TEXT,
      error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(account_id, idem));
      CREATE INDEX IF NOT EXISTS orders_account ON orders(account_id, created_at);
      CREATE INDEX IF NOT EXISTS orders_status ON orders(status);`);
    // The route each order was built on (JSON), so its receipt is read the same way (added after the table first shipped).
    if (!(d.db.prepare('PRAGMA table_info(orders)').all() as { name: string }[]).some(c => c.name === 'route')) d.db.exec('ALTER TABLE orders ADD COLUMN route TEXT');
  }
  /** The router the order's transaction calls (the first listed). */
  get router(): Address { return this.routers[0]!; }
  private now() { return this.d.now?.() ?? Date.now(); }
  private get profile() { return this.chain.profile; }
  private async call(to: Address, data: Hex, block: string | bigint = 'latest', from?: Address, value?: bigint): Promise<Hex> {
    return await this.d.rpc.request({ method: 'eth_call', params: [{ to, data, ...(from ? { from } : {}), ...(value ? { value: hex(value) } : {}) }, typeof block === 'bigint' ? hex(block) : block] }) as Hex;
  }

  private readonly anonShared = new Map<string, { quote: TradeQuote; at: number }>();
  private readonly anonPending = new Map<string, Promise<TradeQuote>>();
  private cachedGas: { price: bigint; at: number } | null = null;
  private async gasPrice(rpc: Rpc): Promise<bigint> {
    const now = this.now();
    if (this.cachedGas && now - this.cachedGas.at < 5_000) return this.cachedGas.price;
    const price = BigInt(await rpc.request({ method: 'eth_gasPrice', params: [] }) as Hex);
    this.cachedGas = { price, at: now };
    return price;
  }
  async quote(input: TradeQuoteRequest, wallet: Address | null, clientKey?: string): Promise<TradeQuote> {
    if (wallet) return this.quoteFresh(input, wallet);
    if (clientKey !== undefined && !this.anonIpQuotes(clientKey))
      throw Object.assign(new Error('Too many quotes. Try again in a minute.'), { code: 'rate_limited', status: 429 });
    const key = JSON.stringify(input), hit = this.anonShared.get(key), now = Date.now();
    if (hit && now - hit.at < ANON_QUOTE_SHARE_MS) return hit.quote;
    const pending = this.anonPending.get(key);
    if (pending) return pending;
    const p = this.quoteFresh(input, null).finally(() => this.anonPending.delete(key));
    this.anonPending.set(key, p);
    const q = await p;
    this.anonShared.set(key, { quote: q, at: Date.now() });
    if (this.anonShared.size > 500) for (const [k, v] of this.anonShared) if (Date.now() - v.at >= ANON_QUOTE_SHARE_MS) this.anonShared.delete(k);
    return q;
  }
  private async quoteFresh(input: TradeQuoteRequest, wallet: Address | null): Promise<TradeQuote> {
    if (wallet && !this.quoteLimit(wallet.toLowerCase())) throw Object.assign(new Error('Too many quotes. Try again in a minute.'), { code: 'rate_limited', status: 429 });
    if (!wallet && !this.anonQuotes('all')) throw Object.assign(new Error('Quotes are busy for signed-out visitors. Sign in to get one now.'), { code: 'rate_limited', status: 429 });
    const coin = this.d.coin(input.coin), venue = this.chain.trade, { native, text } = this.profile;
    if (!coin) throw Object.assign(new Error(`EKO trades ${text.coins} it follows (launched in the last day, or graduated and still trading).`), { code: 'not_found', status: 404 });
    const hypeUsd = this.d.hypeUsd();
    if (!hypeUsd) throw Object.assign(new Error(`The ${native} price is unavailable; try again in a minute.`), { code: 'price_unavailable', status: 503 });
    if (!(input.amountUsd > 0) || input.amountUsd > this.d.maxTradeUsd) throw Object.assign(new Error(`Trades are $1 to $${this.d.maxTradeUsd}.`), { code: 'amount_out_of_range', status: 400 });
    const slippage = Math.round(input.slippageBps);
    if (!(slippage >= 10 && slippage <= 5000)) throw Object.assign(new Error('Slippage must be 0.1% to 50%.'), { code: 'bad_request', status: 400 });
    venue.precheck?.(coin);
    const a = await this.d.assess(coin);
    const route = venue.route(coin, a);
    if (!a) throw Object.assign(new Error('This coin\'s pool could not be read; try again shortly.'), { code: 'route_unavailable', status: 503 });
    const priceHype = coin.trades.at(-1)?.priceHype ?? 0;
    const buy = input.side === 'buy';
    let amountIn = buy ? BigInt(Math.floor((input.amountUsd / hypeUsd) * 1e6)) * 10n ** 12n : priceHype > 0 ? BigInt(Math.floor((input.amountUsd / hypeUsd / priceHype) * 1e6)) * 10n ** 12n : 0n;
    if (!buy && wallet) {
      const bal = BigInt(await this.call(coin.token, encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [wallet] })));
      if (bal < amountIn) amountIn = bal;
    }
    if (amountIn <= 0n) throw Object.assign(new Error(buy ? 'Amount too small.' : 'Nothing to sell.'), { code: 'amount_out_of_range', status: 400 });
    const rpc = wallet ? this.d.rpc : this.anonRpc;
    const expiry = Math.floor(this.now() / 1000) + 1500;
    const neededApprovals = venue.approvals(route, input.side, amountIn, expiry);
    // Run the pool quote, gas price read, and allowance checks concurrently instead of sequentially.
    const [q, gasPrice, approvalChecks] = await Promise.all([
      venue.quote(rpc, route, input.side, amountIn)
        // A venue's own refusal (a closed curve, a buy that would complete it) keeps its code and words; anything else is a failed quote.
        .catch((error: unknown) => { throw (error as { status?: number }).status ? error : Object.assign(new Error('The pool would not quote this trade.'), { code: 'quote_failed', status: 409 }); }),
      this.gasPrice(rpc),
      Promise.all(neededApprovals.map(async (need): Promise<TradeQuote['approvals'][number] | null> => {
        if (need.kind === 'erc20') {
          const given = wallet ? BigInt(await this.call(need.token, encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [wallet, need.spender] }))) : 0n;
          return given < amountIn ? { token: need.token, spender: need.spender, amount: need.amount, kind: 'erc20' } : null;
        }
        let ok = false;
        if (wallet) {
          const [amt, exp] = decodeFunctionResult({ abi: permit2Abi, functionName: 'allowance', data: await this.call(venue.permit2, encodeFunctionData({ abi: permit2Abi, functionName: 'allowance', args: [wallet, need.token, need.spender] })) });
          ok = amt >= amountIn && exp > Math.floor(this.now() / 1000) + 120;
        }
        return ok ? null : { token: need.token, spender: need.spender, amount: need.amount, kind: 'permit2', expiration: need.expiration };
      })),
    ]);
    const expectedOut = q.expectedOut, gas = q.gas ?? DEFAULT_SWAP_GAS;
    const minOut = (expectedOut * BigInt(10_000 - slippage)) / 10_000n;
    // Price impact against the last trade's price: what the quote pays per token versus the market (unless the route's own quoter measured it).
    const execPrice = buy ? Number(amountIn) / Math.max(1, Number(expectedOut)) : Number(expectedOut) / Math.max(1, Number(amountIn));
    const impactBps = q.priceImpactBps ?? (priceHype > 0 ? Math.max(0, Math.round((buy ? execPrice / priceHype - 1 : 1 - execPrice / priceHype) * 10_000)) : 0);
    const checks = this.guard(a, impactBps, buy);
    const decision = checks.some(c => c.status === 'refuse') ? 'refuse' : checks.some(c => c.status === 'warn') ? 'warn' : 'allow';
    const approvals: TradeQuote['approvals'] = approvalChecks.filter((x): x is TradeQuote['approvals'][number] => x !== null);
    const id = `q_${randomBytes(10).toString('hex')}`;
    const quote: TradeQuote = {
      id, coin: coin.token, side: input.side, amountUsd: input.amountUsd, binding: decision !== 'refuse', ...(wallet ? { account: wallet } : {}),
      amountIn: amountIn.toString(), valueWei: (buy ? amountIn : 0n).toString(), networkFeeUsd: (Number(gas + 120_000n) * Number(gasPrice) / 1e18) * hypeUsd,
      // A curve route names the curve (the web accepts it as the call's target and the sell's spender for this coin only).
      route: route.kind === 'curve' ? { venue: 'pons_curve', poolId: route.curve, executable: true } : { venue: 'uniswap_v4', poolId: coin.poolId, executable: true },
      expectedOut: expectedOut.toString(), minOut: minOut.toString(), priceImpactBps: impactBps,
      buyTaxPct: a.taxPct ? a.taxPct.buy : a.currentBuyFeePips !== null ? a.currentBuyFeePips / 1e4 : 0, sellTaxPct: a.taxPct ? a.taxPct.sell : a.config ? a.config.totalFeePips / 1e4 : 0,
      exitCostPct: a.probe?.exitCostPct ?? 0, fee: { bps: 0, usd: 0, destination: null }, approvals,
      guard: { decision, checks }, expiresAt: new Date(this.now() + QUOTE_TTL_MS).toISOString(), asOfBlock: a.block,
    };
    this.quotes.set(id, { quote, route, amountIn, minOut, at: this.now() });
    for (const [k, q] of this.quotes) if (this.now() - q.at > QUOTE_TTL_MS * 4) this.quotes.delete(k);
    return quote;
  }

  /** Guard checks from the coin's live verdict. A confirmed honeypot refuses a buy; Danger and a pending check warn. */
  guard(a: Assessment, impactBps: number, buy: boolean): GuardCheck[] {
    const honeypot = a.verdict.playbooks.some(m => m.id === 'honeypot' && m.level === 'danger');
    const checks: GuardCheck[] = [
      {
        code: 'honeypot',
        status: honeypot ? (buy ? 'refuse' : 'warn') : 'pass',
        label: honeypot
          ? 'A buy-then-sell check could not sell this coin.'
          : a.verdict.level === 'pending' && a.antiSnipe
            ? 'Sell check waits for the launch fee window to end.'
            : a.verdict.level === 'pending' || (a.probe !== undefined && a.probe?.status !== 'sellable')
              ? 'Sell check has not completed yet.'
              : 'A buy-then-sell check sold it back.',
      },
      { code: 'verdict', status: a.verdict.level === 'danger' ? 'warn' : a.verdict.level === 'pending' ? 'warn' : 'pass',
        label: a.verdict.level === 'danger' ? 'EKO rates this coin Danger.' : a.verdict.level === 'pending' ? 'EKO has not finished checking this coin.'
          // Graded on part of its history (it started following the coin late): the level stands, the gap is named.
          : a.verdict.historyPartial ? `EKO rates this coin ${a.verdict.level} on its history since ${a.verdict.historyPartial.since.slice(0, 10)}; holders and early buyers are not counted.`
          : `EKO rates this coin ${a.verdict.level}.` },
    ];
    if (a.antiSnipe) checks.push({ code: 'anti_snipe', status: 'warn', label: `${this.profile.text.earlyFee} is active (${a.antiSnipe.taxPct}% for ${a.antiSnipe.endsInSec} s).`, value: a.antiSnipe.taxPct });
    if (impactBps >= 1000) checks.push({ code: 'price_impact', status: 'warn', label: `This trade moves the price ${(impactBps / 100).toFixed(1)}%.`, value: impactBps / 100 });
    return checks;
  }

  /** Turn a fresh quote into an order and the exact transaction for the wallet, simulated from that wallet first. */
  async order(accountId: string, wallet: Address, body: { quoteId: string; idempotencyKey: string; acknowledged: string[] }): Promise<{ order: TradeOrder; tx: UnsignedTx }> {
    const prior = this.d.db.prepare('SELECT * FROM orders WHERE account_id = ? AND idem = ?').get(accountId, body.idempotencyKey) as Record<string, unknown> | undefined;
    const q = this.quotes.get(body.quoteId);
    if (!q || this.now() > Date.parse(q.quote.expiresAt)) throw Object.assign(new Error('The quote expired. Get a new one.'), { code: 'quote_expired', status: 409 });
    if (q.quote.account && q.quote.account.toLowerCase() !== wallet.toLowerCase()) throw Object.assign(new Error('This quote was for another wallet.'), { code: 'forbidden', status: 403 });
    if (q.quote.guard.decision === 'refuse') throw Object.assign(new Error('EKO refuses this trade.'), { code: 'guard_refused', status: 409 });
    const warn = q.quote.guard.checks.filter(c => c.status === 'warn').map(c => c.code);
    if (warn.some(c => !body.acknowledged.includes(c))) throw Object.assign(new Error('Acknowledge the warnings first.'), { code: 'needs_ack', status: 409 });
    const deadline = BigInt(Math.floor(this.now() / 1000) + 300);
    // The output goes to whoever signs, never to an address named in the request (the venue builds it that way).
    const swap = this.chain.trade.build(q.route, q.quote.side, q.amountIn, q.minOut, deadline, wallet);
    if (!prior) {
      if (!this.orderLimit(accountId)) throw Object.assign(new Error('Too many orders. Try again in a minute.'), { code: 'rate_limited', status: 429 });
      const open = (this.d.db.prepare(`SELECT count(*) AS n FROM orders WHERE account_id = ? AND status IN ('awaiting_signature','submitted')`).get(accountId) as { n: number }).n;
      if (open >= MAX_IN_FLIGHT) throw Object.assign(new Error(`Up to ${MAX_IN_FLIGHT} orders can wait at once. Sign or cancel one first.`), { code: 'rate_limited', status: 429 });
      assertStorage();
    }
    // The exact call, from the wallet, now: it must not revert (the swap enforces the minimum out). A repeated request for
    // an order already made (same idempotency key) returns it without another simulation.
    if (!prior) try { await this.call(swap.to, swap.data, 'latest', wallet, swap.value); }
    catch (error) {
      const msg = String((error as Error).message);
      const code = /insufficient funds|balance/i.test(msg) ? 'insufficient_balance' : /allowance|permit|TRANSFER_FROM|AllowanceExpired|InsufficientAllowance/i.test(msg) ? 'approval_required' : 'simulation_failed';
      throw Object.assign(new Error(code === 'insufficient_balance' ? `Not enough ${this.profile.native} in the wallet for this buy plus gas.` : code === 'approval_required' ? 'Approve the coin first.' : 'A simulation of this exact trade failed; it was not sent. Get a new quote.'), { code, status: 409 });
    }
    const t = Math.floor(this.now() / 1000);
    const id = prior ? String(prior.id) : `ord_${randomBytes(10).toString('hex')}`;
    if (!prior) this.d.db.prepare(`INSERT INTO orders(id, account_id, wallet, quote_id, idem, coin, side, amount_in, min_out, status, created_at, updated_at, route) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, accountId, wallet.toLowerCase(), q.quote.id, body.idempotencyKey, q.quote.coin.toLowerCase(), q.quote.side, q.amountIn.toString(), q.minOut.toString(), 'awaiting_signature', t, t, JSON.stringify(q.route));
    // Order history keeps each account's newest ORDERS_KEPT settled orders; nothing still in flight is deleted.
    if (!prior) this.d.db.prepare(`DELETE FROM orders WHERE account_id = ? AND status NOT IN ('awaiting_signature','submitted') AND id NOT IN
      (SELECT id FROM orders WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`).run(accountId, accountId, ORDERS_KEPT);
    return { order: this.get(accountId, id)!, tx: { chainId: this.profile.id, to: swap.to, data: swap.data, value: swap.value.toString() } };
  }

  /** A quote's approvals as unsigned transactions (exact amounts; the Permit2 allowance expires with the quote's window). */
  approvalTxs(q: TradeQuote): UnsignedTx[] {
    const chainId = this.profile.id;
    return q.approvals.map(a => a.kind === 'erc20'
      ? { chainId, to: a.token, value: '0', data: encodeFunctionData({ abi: parseAbi(['function approve(address spender, uint256 amount) returns (bool)']), functionName: 'approve', args: [a.spender, BigInt(a.amount)] }) }
      : { chainId, to: this.permit2, value: '0', data: encodeFunctionData({ abi: parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']), functionName: 'approve',
        args: [a.token, a.spender, BigInt(a.amount), a.expiration ?? Math.floor(this.now() / 1000) + 1500] }) });
  }

  get(accountId: string, id: string): TradeOrder | null {
    const r = this.d.db.prepare('SELECT * FROM orders WHERE id = ? AND account_id = ?').get(id, accountId) as Record<string, string | number | null> | undefined;
    return r ? toOrder(r) : null;
  }
  list(accountId: string): TradeOrder[] {
    return (this.d.db.prepare('SELECT * FROM orders WHERE account_id = ? ORDER BY created_at DESC LIMIT 100').all(accountId) as Record<string, string | number | null>[]).map(toOrder);
  }
  submitted(accountId: string, id: string, txHash: string): TradeOrder | null {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw Object.assign(new Error('Bad transaction hash.'), { code: 'bad_request', status: 400 });
    this.d.db.prepare(`UPDATE orders SET status = 'submitted', tx_hash = ?, updated_at = ? WHERE id = ? AND account_id = ? AND status IN ('awaiting_signature','submitted')`).run(txHash.toLowerCase(), Math.floor(this.now() / 1000), id, accountId);
    const order = this.emit(accountId, id);
    if (order?.status === 'submitted') this.scheduleFastReconcile(accountId, id);
    return order;
  }
  /** Fast sub-second receipt probes right after submission (L2 blocks confirm in ~250ms, no need to wait 2-5s for the tick loop). */
  private scheduleFastReconcile(accountId: string, id: string) {
    const delays = [350, 900, 1800];
    const step = (idx: number) => {
      if (idx >= delays.length) return;
      const t = setTimeout(() => {
        try {
          const r = this.d.db.prepare(`SELECT * FROM orders WHERE id = ? AND account_id = ? AND status = 'submitted' AND tx_hash IS NOT NULL`).get(id, accountId) as Record<string, string | number | null> | undefined;
          if (!r) return;
          void this.reconcileOne(r, Math.floor(this.now() / 1000)).then((settled) => { if (!settled) step(idx + 1); }).catch(() => step(idx + 1));
        } catch { /* db may have closed in short-lived tests */ }
      }, delays[idx]!);
      t.unref?.();
    };
    step(0);
  }
  rejected(accountId: string, id: string, code: string): TradeOrder | null {
    this.d.db.prepare(`UPDATE orders SET status = 'rejected', error_code = ?, updated_at = ? WHERE id = ? AND account_id = ? AND status = 'awaiting_signature'`).run(code === 'user_rejected' ? code : 'signing_failed', Math.floor(this.now() / 1000), id, accountId);
    return this.emit(accountId, id);
  }
  private emit(accountId: string, id: string) { const o = this.get(accountId, id); if (o) this.d.onOrder?.(accountId, o); return o; }

  /** Delete an account's orders (the account's "delete my data"). */
  erase(accountId: string) { this.d.db.prepare('DELETE FROM orders WHERE account_id = ?').run(accountId); }

  /** Settle submitted orders from their receipts; orders never sent expire. Run every few seconds. */
  async reconcile() {
    const t = Math.floor(this.now() / 1000);
    this.d.db.prepare(`UPDATE orders SET status = 'expired', updated_at = ? WHERE status = 'awaiting_signature' AND created_at < ?`).run(t, t - 600);
    const open = this.d.db.prepare(`SELECT * FROM orders WHERE status = 'submitted' AND tx_hash IS NOT NULL ORDER BY updated_at LIMIT 20`).all() as Record<string, string | number | null>[];
    for (const r of open) await this.reconcileOne(r, t);
  }

  private async reconcileOne(r: Record<string, string | number | null>, t: number): Promise<boolean> {
    // A receipt check that could not run (busy, RPC error) is skipped, never read as "not mined".
    let unread = false;
    const receipt = await (this.d.receiptRpc ?? this.d.rpc).request({ method: 'eth_getTransactionReceipt', params: [r.tx_hash] }).catch(() => { unread = true; return null; }) as SwapReceipt | null;
    if (unread) return false;
    if (!receipt) { if (Number(r.updated_at) < t - 900) { this.d.db.prepare(`UPDATE orders SET status = 'failed', error_code = 'not_mined', updated_at = ? WHERE id = ? AND status = 'submitted'`).run(t, r.id); return true; } return false; }
    const wallet = String(r.wallet), coin = getAddress(String(r.coin)), side = r.side as 'buy' | 'sell';
    // Orders from before routes were stored were all Elysium v4 swaps, whose receipts are read by the coin alone.
    const route = (r.route ? JSON.parse(String(r.route)) : { kind: 'v4', key: { currency0: zeroAddress, currency1: coin, fee: 0, tickSpacing: 0, hooks: zeroAddress }, token: coin }) as TradeRoute;
    let fill: { filledIn?: bigint; filledOut?: bigint } | null = null;
    try { fill = this.chain.trade.fill(receipt, route, side, getAddress(wallet)); } catch { fill = null; }
    let filledIn: string | null = fill?.filledIn?.toString() ?? null, filledOut: string | null = fill?.filledOut?.toString() ?? null;
    const ok = receipt.status === '0x1';
    // The pool's Swap amount is before the launchpad's fee (Montra takes it from the HYPE side, both ways). Record what the
    // wallet paid and got: a buy pays exactly the transaction's value; a sell's native coin is the wallet's balance change.
    if (ok && side === 'buy') filledIn = String(r.amount_in);
    if (ok && side === 'sell' && filledOut) {
      const got = await this.received(wallet as Address, receipt, BigInt(filledOut));
      // Balances not readable (busy, RPC error): settle on a later pass; after a minute, record the pool's amount.
      if (got === null && Number(r.updated_at) > t - 60) return false;
      if (got !== null) filledOut = got.toString();
    }
    const upd = this.d.db.prepare(`UPDATE orders SET status = ?, filled_in = ?, filled_out = ?, error_code = ?, updated_at = ? WHERE id = ? AND status = 'submitted'`).run(ok ? 'confirmed' : 'failed', filledIn, filledOut, ok ? null : 'reverted', t, r.id);
    if (Number(upd.changes) > 0) this.emit(String(r.account_id), String(r.id));
    return true;
  }

  /** The native coin a sell paid the wallet: its balance change over the block plus the gas it spent. The pool's amount when the change
   *  makes no sense (other activity of the wallet in the same block); null when the balances could not be read. */
  private async received(wallet: Address, receipt: SwapReceipt, poolAmount: bigint): Promise<bigint | null> {
    try {
      const rpc = this.d.receiptRpc ?? this.d.rpc, block = BigInt(receipt.blockNumber);
      const bal = async (b: bigint) => BigInt(await rpc.request({ method: 'eth_getBalance', params: [wallet, hex(b)] }) as Hex);
      const [before, after] = await Promise.all([bal(block - 1n), bal(block)]);
      const got = after - before + BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice ?? '0x0');
      return got > 0n && got <= poolAmount ? got : poolAmount;
    } catch { return null; }
  }
}

function toOrder(r: Record<string, string | number | null>): TradeOrder {
  return { id: String(r.id), quoteId: String(r.quote_id), status: r.status as TradeOrder['status'], coin: getAddress(String(r.coin)), side: r.side as 'buy' | 'sell', feeBps: 0,
    ...(r.tx_hash ? { txHash: String(r.tx_hash) } : {}), ...(r.filled_in ? { filledIn: String(r.filled_in) } : {}), ...(r.filled_out ? { filledOut: String(r.filled_out) } : {}),
    ...(r.error_code ? { errorCode: String(r.error_code) } : {}), createdAt: new Date(Number(r.created_at) * 1000).toISOString() };
}

/** The trade routes the web app's guarded flow calls (signed-in wallets only, except quotes). */
export function registerTradeRoutes(app: FastifyInstance, trading: Trading, auth: { account: (req: FastifyRequest) => { id: string; wallet: Address } | null }) {
  const send = (reply: FastifyReply, error: unknown) => {
    const e = error as { status?: number; code?: string; message?: string };
    return reply.code(e.status ?? 500).send({ error: e.code ?? 'internal_error', message: e.status ? e.message : 'Trading is unavailable right now.' });
  };
  const quoteLimit = limiter(QUOTES_PER_MIN, 60_000);
  app.post('/v1/trade/quote', async (req, reply) => {
    // Quotes are public, but each spends paid-lane RPC reads: limited per client address.
    if (!quoteLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many quotes. Try again in a minute.' });
    const parsed = TradeQuoteRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request', message: 'Malformed quote request.' });
    const a = auth.account(req);
    try { return await trading.quote(parsed.data, a?.wallet ?? null, req.ip); } catch (error) { return send(reply, error); }
  });
  const orderLimit = limiter(ORDERS_PER_MIN, 60_000), orderAddressLimit = limiter(ORDERS_PER_MIN_PER_ADDRESS, 60_000);
  app.post<{ Body: { quoteId?: unknown; idempotencyKey?: unknown; acknowledged?: unknown } }>('/v1/trade/order', async (req, reply) => {
    const a = auth.account(req);
    if (!a) return reply.code(401).send({ error: 'wallet_auth_required', message: 'Sign in with your wallet to trade.' });
    if (!orderLimit(a.id) || !orderAddressLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many orders. Try again in a minute.' });
    const b = req.body ?? {};
    if (typeof b.quoteId !== 'string' || typeof b.idempotencyKey !== 'string' || b.idempotencyKey.length > 80 || !Array.isArray(b.acknowledged) || !b.acknowledged.every(x => typeof x === 'string'))
      return reply.code(400).send({ error: 'bad_request', message: 'Malformed order.' });
    try { return await trading.order(a.id, a.wallet, { quoteId: b.quoteId, idempotencyKey: b.idempotencyKey, acknowledged: b.acknowledged as string[] }); } catch (error) { return send(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: { txHash?: unknown } }>('/v1/trade/order/:id/submitted', async (req, reply) => {
    const a = auth.account(req);
    if (!a) return reply.code(401).send({ error: 'wallet_auth_required', message: 'Sign in with your wallet.' });
    try { return trading.submitted(a.id, req.params.id, String(req.body?.txHash ?? '')) ?? reply.code(404).send({ error: 'not_found', message: 'No such order.' }); } catch (error) { return send(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: { code?: unknown } }>('/v1/trade/order/:id/rejected', async (req, reply) => {
    const a = auth.account(req);
    if (!a) return reply.code(401).send({ error: 'wallet_auth_required', message: 'Sign in with your wallet.' });
    return trading.rejected(a.id, req.params.id, String(req.body?.code ?? '')) ?? reply.code(404).send({ error: 'not_found', message: 'No such order.' });
  });
  app.get<{ Params: { id: string } }>('/v1/trade/orders/:id', async (req, reply) => {
    const a = auth.account(req);
    if (!a) return reply.code(401).send({ error: 'wallet_auth_required', message: 'Sign in with your wallet.' });
    return trading.get(a.id, req.params.id) ?? reply.code(404).send({ error: 'not_found', message: 'No such order.' });
  });
  app.get('/v1/trade/orders', async (req, reply) => {
    const a = auth.account(req);
    if (!a) return reply.code(401).send({ error: 'wallet_auth_required', message: 'Sign in with your wallet.' });
    return { rows: trading.list(a.id), cursor: null };
  });
}
