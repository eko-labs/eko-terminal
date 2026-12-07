import { describe, expect, it } from 'vitest';
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem';
import type { CoinState } from '../src/tracker.js';
import { positions } from '../src/positions.js';
import { DEFAULT_THRESHOLD_USD, DEFAULT_TREND_BUCKETS, holderQuality } from '../src/holder-quality.js';

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const token = A(0x70c);
const manager = A(0x9a1);
const launcher = A(0xfac);
const router = A(0x707);
const protocol = A(0x9e0);
const dev = A(0xde5);

const LAUNCH = 1000;
const T0 = 1_800_000_000;
const e18 = 10n ** 18n;
const SUPPLY = 1_000_000_000n * e18; // 1B tokens

let seq = 0;

function makeCoin(over: Partial<CoinState> = {}): CoinState {
  const c = {
    launchpad: 'pons',
    key: null,
    flipped: false,
    supplyFromMints: false,
    launcher,
    manager,
    token,
    creator: dev,
    poolId: `0x${'0'.repeat(64)}`,
    quote: zeroAddress,
    supply: SUPPLY,
    configId: 0n,
    firstBuyIn: 0n,
    firstBuyOut: 0n,
    feeRecipient: dev,
    feeLocked: false,
    block: LAUNCH,
    ts: T0,
    tx: `0x${'1'.repeat(64)}`,
    trades: [],
    netHype: 0,
    sqrtPriceX96: null,
    graduated: false,
    name: 'TestCoin',
    symbol: 'TCOIN',
    flows: [],
    ...over,
  } as CoinState;
  c.flows.push({ tx: c.tx, block: LAUNCH, ts: T0, from: zeroAddress, to: manager.toLowerCase(), value: SUPPLY });
  return c;
}

/** Trade `whole` tokens for `eth` native currency at `sec` after launch via a pass-through router. */
function trade(c: CoinState, wallet: Address, side: 'buy' | 'sell', eth: number, sec: number, whole: number): Hex {
  const decimals = c.decimals ?? 18;
  const scale = 10n ** BigInt(decimals);
  const value = BigInt(Math.round(whole)) * scale;
  const tx = keccak256(toHex(`hq-tx-${seq++}`));
  const ts = T0 + sec;
  const block = LAUNCH + sec;
  // Note: CoinState.trades stores priceHype in 18-decimal base units (views.ts unitScale scales for non-18 decimals).
  const tokens18 = Number(value) / 1e18;
  c.trades.push({ ts, block, tx, sender: router, side, hype: eth, tokens: tokens18, priceHype: eth / tokens18 });
  const pool = manager.toLowerCase();
  const w = wallet.toLowerCase();
  const r = router.toLowerCase();
  const legs = side === 'buy' ? [[pool, r], [r, w]] : [[w, r], [r, pool]];
  for (const [from, to] of legs) {
    c.flows.push({ tx, block, ts, from: from!, to: to!, value });
  }
  return tx;
}

function transfer(c: CoinState, from: Address, to: Address, whole: number, sec: number) {
  const decimals = c.decimals ?? 18;
  const value = BigInt(Math.round(whole)) * 10n ** BigInt(decimals);
  c.flows.push({
    tx: keccak256(toHex(`hq-xfer-${seq++}`)),
    block: LAUNCH + sec,
    ts: T0 + sec,
    from: from.toLowerCase(),
    to: to.toLowerCase(),
    value,
  });
}

describe('holderQuality', () => {
  it('separates real holders, dust holders, and transfer-only holders in USD mode', () => {
    const c = makeCoin();
    // Native = $2000. Price = 0.0005 ETH / 1000 tokens = 5e-7 ETH/token => $0.001 / token.
    // So 10,000 tokens = $10 (exact threshold), 9,000 tokens = $9 (dust).
    const w1 = A(0x101); // buys 50,000 ($50) -> real, bought
    const w2 = A(0x102); // buys 10,000 ($10) -> real (exact boundary), bought
    const w3 = A(0x103); // buys 5,000 ($5) -> dust, bought
    const w4 = A(0x104); // receives 2,000 ($2) by transfer -> dust, transfer-only
    const w5 = A(0x105); // receives 15,000 ($15) by transfer -> real, transfer-only
    const w6 = A(0x106); // buys 20,000 then sells all -> inactive (excluded from counts)

    trade(c, w1, 'buy', 0.025, 10, 50_000);
    trade(c, w2, 'buy', 0.005, 20, 10_000);
    trade(c, w3, 'buy', 0.0025, 30, 5_000);
    trade(c, w6, 'buy', 0.01, 40, 20_000);
    transfer(c, w1, w4, 2_000, 50); // w1 now holds 48,000 ($48)
    transfer(c, w1, w5, 15_000, 60); // w1 now holds 33,000 ($33)
    // Also send tokens to protocol address (must be excluded)
    transfer(c, w1, protocol, 3_000, 70); // w1 now holds 30,000 ($30)
    // w6 sells all 20,000 at same price ($0.001/token => 0.01 ETH)
    trade(c, w6, 'sell', 0.01, 80, 20_000);

    const excluded = [protocol];
    const book = positions(c, { excluded });
    const res = holderQuality(c, book, { excluded, nativeUsd: 2000, asOfBlock: LAUNCH + 80, nowSec: T0 + 120 });

    expect(res.version).toBe(2);
    expect(res.coin).toBe(token);
    expect(res.asOfBlock).toBe(LAUNCH + 80);
    expect(res.history).toEqual(book.history);
    expect(res.thresholdMode).toBe('usd');
    expect(res.thresholdUsd).toBe(DEFAULT_THRESHOLD_USD);

    // Active holders: w1 ($30), w2 ($10), w3 ($5), w4 ($2), w5 ($15) -> 5 total
    expect(res.totalHolders).toBe(5);
    expect(res.realHolders).toBe(3); // w1, w2, w5
    expect(res.dustHolders).toBe(2); // w3, w4
    expect(res.dustPct).toBe(40);
    expect(res.transferOnlyHolders).toBe(2); // w4, w5
    expect(res.transferOnlyPct).toBe(40);
  });

  it('respects custom thresholdUsd and non-18 token decimals', () => {
    const c = makeCoin({ decimals: 9, supply: 1_000_000_000n * 10n ** 9n });
    const w1 = A(0x201);
    const w2 = A(0x202);
    // Native = $1000. 0.05 ETH for 1,000 whole tokens -> $50 for 1,000 tokens ($0.05/token).
    trade(c, w1, 'buy', 0.05, 10, 1_000); // $50
    trade(c, w2, 'buy', 0.01, 20, 200);   // $10

    const book = positions(c, { excluded: [] });
    const res = holderQuality(c, book, { excluded: [], nativeUsd: 1000, thresholdUsd: 25, asOfBlock: LAUNCH + 20 });

    expect(res.thresholdMode).toBe('usd');
    expect(res.thresholdUsd).toBe(25);
    expect(res.totalHolders).toBe(2);
    expect(res.realHolders).toBe(1);
    expect(res.dustHolders).toBe(1);
    expect(res.dustPct).toBe(50);
  });

  it('falls back to 0.01% of supply when nativeUsd or coin price is unavailable', () => {
    const c = makeCoin(); // supply = 1,000,000,000 whole tokens; 0.01% = 100,000 tokens
    const big = A(0x301);
    const exact = A(0x302);
    const small = A(0x303);

    trade(c, big, 'buy', 1, 10, 500_000);
    trade(c, exact, 'buy', 0.2, 20, 100_000); // exactly 0.01%
    trade(c, small, 'buy', 0.01, 30, 99_999); // just below 0.01%

    const book = positions(c, { excluded: [] });
    const resNoUsd = holderQuality(c, book, { excluded: [], nativeUsd: null, asOfBlock: LAUNCH + 30 });

    expect(resNoUsd.thresholdMode).toBe('supply_pct');
    expect(resNoUsd.thresholdUsd).toBeNull();
    expect(resNoUsd.totalHolders).toBe(3);
    expect(resNoUsd.realHolders).toBe(2);
    expect(resNoUsd.dustHolders).toBe(1);
    expect(resNoUsd.dustPct).toBe(33.3);

    // Also verify when book.price is null (unpriced coin with transfer-only holders)
    const cUnpriced = makeCoin();
    transfer(cUnpriced, manager, big, 200_000, 10);
    transfer(cUnpriced, manager, small, 50_000, 20);
    const bookUnpriced = positions(cUnpriced, { excluded: [] });
    expect(bookUnpriced.price).toBeNull();
    const resUnpriced = holderQuality(cUnpriced, bookUnpriced, { excluded: [], nativeUsd: 2500, asOfBlock: LAUNCH + 20 });

    expect(resUnpriced.thresholdMode).toBe('supply_pct');
    expect(resUnpriced.thresholdUsd).toBeNull();
    expect(resUnpriced.totalHolders).toBe(2);
    expect(resUnpriced.realHolders).toBe(1);
    expect(resUnpriced.dustHolders).toBe(1);
    expect(resUnpriced.transferOnlyHolders).toBe(2);
    expect(resUnpriced.transferOnlyPct).toBe(100);
  });

  it('builds a bucketed holder-count trend from flows, tracking rises, exits, and matching final holder count', () => {
    const c = makeCoin();
    const w1 = A(0x401);
    const w2 = A(0x402);
    const w3 = A(0x403);

    // t=0: mint only -> 0 holders
    // t=100: w1 buys -> 1 holder
    // t=200: w2 buys -> 2 holders
    // t=300: w3 receives transfer -> 3 holders
    // t=400: w2 sells all -> 2 holders
    trade(c, w1, 'buy', 1, 100, 1_000_000);
    trade(c, w2, 'buy', 1, 200, 1_000_000);
    transfer(c, w1, w3, 100_000, 300);
    trade(c, w2, 'sell', 1, 400, 1_000_000);

    const book = positions(c, { excluded: [] });
    const res = holderQuality(c, book, { excluded: [], nativeUsd: 2000, nowSec: T0 + 500, buckets: 6, asOfBlock: LAUNCH + 400 });

    expect(res.totalHolders).toBe(2);
    expect(res.trend).toEqual([
      { ts: T0, holders: 0 },
      { ts: T0 + 100, holders: 1 },
      { ts: T0 + 200, holders: 2 },
      { ts: T0 + 300, holders: 3 },
      { ts: T0 + 400, holders: 2 },
      { ts: T0 + 500, holders: 2 },
    ]);
    expect(res.trend.at(-1)?.holders).toBe(res.totalHolders);
  });

  it('defaults to 24 trend buckets over a long span and returns empty trend when coin.flows is empty', () => {
    const c = makeCoin();
    trade(c, A(0x501), 'buy', 1, 100, 1_000_000);
    trade(c, A(0x502), 'buy', 1, 1000, 1_000_000);
    const book = positions(c, { excluded: [] });
    const res = holderQuality(c, book, { excluded: [], nativeUsd: 2000, nowSec: T0 + 3600 });

    expect(res.trend).toHaveLength(DEFAULT_TREND_BUCKETS);
    expect(res.trend[0]).toEqual({ ts: T0, holders: 0 });
    expect(res.trend.at(-1)).toEqual({ ts: T0 + 3600, holders: 2 });

    // Empty flows
    const emptyCoin = makeCoin();
    emptyCoin.flows = [];
    const emptyBook = positions(emptyCoin, { excluded: [] });
    const emptyRes = holderQuality(emptyCoin, emptyBook, { excluded: [], nativeUsd: 2000, asOfBlock: LAUNCH });
    expect(emptyRes.totalHolders).toBe(0);
    expect(emptyRes.realHolders).toBe(0);
    expect(emptyRes.dustHolders).toBe(0);
    expect(emptyRes.dustPct).toBe(0);
    expect(emptyRes.transferOnlyHolders).toBe(0);
    expect(emptyRes.transferOnlyPct).toBe(0);
    expect(emptyRes.trend).toEqual([]);
  });

  it('handles zero-span timestamps without duplicating buckets', () => {
    const c = makeCoin();
    trade(c, A(0x601), 'buy', 1, 0, 1_000_000);
    const book = positions(c, { excluded: [] });
    const res = holderQuality(c, book, { excluded: [], nativeUsd: 2000, nowSec: T0 });

    expect(res.trend).toEqual([{ ts: T0, holders: 1 }]);
  });
});
