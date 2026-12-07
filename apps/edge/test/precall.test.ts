import { describe, expect, it } from 'vitest';
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { compactFlows, type CoinState } from '../src/tracker.js';
import { preCallReport, type PreCallOptions } from '../src/precall.js';

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const token = A(0x70c);
const manager = A(0x9a1);
const launcher = A(0xfac);
const router = A(0x707);
const protocol = A(0x9e0);
const dev = A(0xde5);
const w1 = A(0x101);
const w2 = A(0x102);
const w3 = A(0x103);
const w4 = A(0x104);
const w5 = A(0x105);
const b1 = A(0xb01);
const b2 = A(0xb02);
const feeTaker = A(0xfee);

const LAUNCH = 1000;
const T0 = 1_800_000_000;
const e18 = 10n ** 18n;
const M = 1_000_000n * e18;
const SUPPLY = 1000n * M;

function launched(over: Partial<CoinState> = {}): CoinState {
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

let seq = 0;
function trade(c: CoinState, wallet: Address, side: 'buy' | 'sell', native: number, sec: number, millions: number): Hex {
  const tx = keccak256(toHex(`precall-tx-${seq++}`));
  const ts = T0 + sec;
  const block = LAUNCH + sec;
  const value = BigInt(millions) * M;
  c.trades.push({ ts, block, tx, sender: router, side, hype: native, tokens: millions * 1e6, priceHype: native / (millions * 1e6) });
  const pool = manager.toLowerCase();
  const w = wallet.toLowerCase();
  const r = router.toLowerCase();
  for (const [from, to] of side === 'buy' ? [[pool, r], [r, w]] : [[w, r], [r, pool]]) {
    c.flows.push({ tx, block, ts, from: from!, to: to!, value });
  }
  return tx;
}

function transfer(c: CoinState, from: Address, to: Address, millions: number, sec: number) {
  c.flows.push({
    tx: keccak256(toHex(`precall-xfer-${seq++}`)),
    block: LAUNCH + sec,
    ts: T0 + sec,
    from: from.toLowerCase(),
    to: to.toLowerCase(),
    value: BigInt(millions) * M,
  });
}

function baseOpts(over: Partial<PreCallOptions> = {}): PreCallOptions {
  return {
    callTs: T0 + 3600,
    windowMin: 15,
    excluded: [protocol],
    sniperBlocks: 10,
    bundle: { firstBlocks: 35, minWallets: 3 },
    native: 'ETH',
    nativeUsd: 3000,
    asOfBlock: LAUNCH + 8000,
    nowSec: T0 + 8000,
    ...over,
  };
}

describe('preCallReport', () => {
  it('identifies pre-call buyers, measures post-call selling, and excludes wallets outside the window', () => {
    const c = launched();
    const callSec = 3600; // callTs = T0 + 3600, windowMin = 15 => pre-window [2700, 3600], post-window (3600, 7200]

    // Outside pre-window: bought 20m before call, dumped right after -> excluded
    trade(c, w4, 'buy', 2, callSec - 1200, 40);
    trade(c, w4, 'sell', 3, callSec + 120, 40);

    // Post-call buyer only -> excluded
    trade(c, w5, 'buy', 1, callSec + 30, 20);
    trade(c, w5, 'sell', 1.2, callSec + 300, 20);

    // w1: bought twice in pre-window (10m before & 2m before), dumped 80% in two post-call sells (3m & 12m after)
    trade(c, w1, 'buy', 0.6, callSec - 600, 30);
    trade(c, w1, 'buy', 0.4, callSec - 120, 20);
    trade(c, w1, 'sell', 0.9, callSec + 180, 25);
    trade(c, w1, 'sell', 0.5, callSec + 720, 15);

    // w2: bought once 5m before, sold 25% after (not >= 50%, so sellersAfter++ but dumpedAfter = false)
    trade(c, w2, 'buy', 0.8, callSec - 300, 40);
    trade(c, w2, 'sell', 0.25, callSec + 600, 10);

    // w3: bought 1m before, never sold after
    trade(c, w3, 'buy', 0.5, callSec - 60, 10);

    const r = preCallReport(c, baseOpts({ callTs: T0 + callSec }));

    expect(r.version).toBe(2);
    expect(r.coin).toBe(token);
    expect(r.native).toBe('ETH');
    expect(r.callTs).toBe(T0 + callSec);
    expect(r.windowMin).toBe(15);
    expect(r.afterWindowMin).toBe(60);
    expect(r.unpriced).toBeUndefined();
    expect(r.history).toEqual({ complete: true, since: T0 });

    expect(r.preBuyers).toBe(3);
    expect(r.sellersAfter).toBe(2);
    expect(r.dumpedCount).toBe(1);
    expect(r.preBought).toEqual({ native: 2.3, usd: 6900 });
    expect(r.soldAfter).toEqual({ native: 1.65, usd: 4950 });
    // Total pre-bought tokens = 50 + 40 + 10 = 100M; sold after = 40 + 10 + 0 = 50M => 50%
    expect(r.dumpedSharePct).toBe(50);

    // Sorted by postSoldNative desc, then preBoughtNative desc
    expect(r.wallets.map(w => w.wallet)).toEqual([w1, w2, w3]);

    expect(r.wallets[0]).toEqual({
      wallet: w1,
      roles: [],
      preBought: { native: 1, usd: 3000 },
      postSold: { native: 1.4, usd: 4200 },
      preBuys: 2,
      postSells: 2,
      firstBuySecBefore: 600,
      firstSellSecAfter: 180,
      soldPct: 80,
      dumpedAfter: true,
    });

    expect(r.wallets[1]).toEqual({
      wallet: w2,
      roles: [],
      preBought: { native: 0.8, usd: 2400 },
      postSold: { native: 0.25, usd: 750 },
      preBuys: 1,
      postSells: 1,
      firstBuySecBefore: 300,
      firstSellSecAfter: 600,
      soldPct: 25,
      dumpedAfter: false,
    });

    expect(r.wallets[2]).toEqual({
      wallet: w3,
      roles: [],
      preBought: { native: 0.5, usd: 1500 },
      postSold: { native: 0, usd: 0 },
      preBuys: 1,
      postSells: 0,
      firstBuySecBefore: 60,
      firstSellSecAfter: null,
      soldPct: 0,
      dumpedAfter: false,
    });
  });

  it('enforces exact window boundaries and afterEnd cap', () => {
    const c = launched();
    const callSec = 2000; // windowMin=10 => windowStart = 1400, callTs = 2000, afterEnd = min(nowSec, 2000 + 3600 = 5600)

    // Buy exactly at windowStart (included) & sell exactly at callTs (NOT post-call)
    trade(c, w1, 'buy', 1, 1400, 10);
    trade(c, w1, 'sell', 1, 2000, 10);

    // Buy exactly at callTs (included, firstBuySecBefore=0) & sell exactly at afterEnd (included)
    trade(c, w2, 'buy', 1, 2000, 10);
    trade(c, w2, 'sell', 1.2, 5600, 10);

    // Buy at windowStart - 1 (excluded)
    trade(c, w3, 'buy', 1, 1399, 10);

    // Buy inside window, sell at afterEnd + 1 (sell excluded)
    trade(c, w4, 'buy', 0.5, 1900, 10);
    trade(c, w4, 'sell', 0.8, 5601, 10);

    const r = preCallReport(c, baseOpts({ callTs: T0 + callSec, windowMin: 10, nowSec: T0 + 7000 }));
    expect(r.preBuyers).toBe(3);
    expect(r.sellersAfter).toBe(1);
    expect(r.wallets.map(w => w.wallet)).toEqual([w2, w1, w4]);
    expect(r.wallets[0]).toMatchObject({ wallet: w2, firstBuySecBefore: 0, firstSellSecAfter: 3600, soldPct: 100, dumpedAfter: true });
    expect(r.wallets[1]).toMatchObject({ wallet: w1, firstBuySecBefore: 600, firstSellSecAfter: null, soldPct: 0, dumpedAfter: false });
    expect(r.wallets[2]).toMatchObject({ wallet: w4, firstBuySecBefore: 100, firstSellSecAfter: null, soldPct: 0, dumpedAfter: false });

    // Large lookback (60m) expands post-window to 2 * 60 = 120m when nowSec allows
    const wide = preCallReport(c, baseOpts({ callTs: T0 + callSec, windowMin: 60, nowSec: T0 + callSec + 8000 }));
    expect(wide.afterWindowMin).toBe(120);

    // Capped by nowSec when call is recent
    const recent = preCallReport(c, baseOpts({ callTs: T0 + callSec, windowMin: 15, nowSec: T0 + callSec + 900 }));
    expect(recent.afterWindowMin).toBe(15);
  });

  it('caps soldPct at 100% and caps per-wallet contribution to dumpedSharePct when selling older inventory', () => {
    const c = launched();
    const callSec = 3600;

    // w1 bought 100M long before the window, topped up 10M in pre-window, then sold 110M after call
    trade(c, w1, 'buy', 2, 100, 100);
    trade(c, w1, 'buy', 0.2, callSec - 60, 10);
    trade(c, w1, 'sell', 3, callSec + 60, 110);

    // w2 bought 90M in pre-window and held everything
    trade(c, w2, 'buy', 1.8, callSec - 120, 90);

    const r = preCallReport(c, baseOpts({ callTs: T0 + callSec }));
    expect(r.wallets[0]).toMatchObject({ wallet: w1, soldPct: 100, dumpedAfter: true });
    expect(r.wallets[1]).toMatchObject({ wallet: w2, soldPct: 0, dumpedAfter: false });
    // Only 10M of the 100M total pre-bought tokens belonged to w1 and were sold => 10%
    expect(r.dumpedSharePct).toBe(10);
  });

  it('attributes bundled multi-wallet buys, tags dev/bundle/sniper roles, and ignores plain transfers and fee payouts', () => {
    const c = launched();

    // Launch block: dev buys (role: dev)
    trade(c, dev, 'buy', 0.5, 0, 10);

    // Block +2: bundler buys for b1 (10M) and b2 (30M) in a single tx for 4 ETH (roles: bundle, sniper)
    const bundleTx = keccak256(toHex('bundle-launch-tx'));
    c.trades.push({ ts: T0 + 2, block: LAUNCH + 2, tx: bundleTx, sender: router, side: 'buy', hype: 4, tokens: 40e6, priceHype: 1e-7 });
    c.flows.push({ tx: bundleTx, block: LAUNCH + 2, ts: T0 + 2, from: manager.toLowerCase(), to: router.toLowerCase(), value: 40n * M });
    c.flows.push({ tx: bundleTx, block: LAUNCH + 2, ts: T0 + 2, from: router.toLowerCase(), to: b1.toLowerCase(), value: 10n * M });
    c.flows.push({ tx: bundleTx, block: LAUNCH + 2, ts: T0 + 2, from: router.toLowerCase(), to: b2.toLowerCase(), value: 30n * M });

    // Launchpad fee payout in a swap tx: feeTaker receives tokens from launcher, not pool -> not a buyer
    const buyTx = trade(c, w1, 'buy', 1, 20, 10);
    c.flows.push({ tx: buyTx, block: LAUNCH + 20, ts: T0 + 20, from: manager.toLowerCase(), to: launcher.toLowerCase(), value: 5n * M });
    c.flows.push({ tx: buyTx, block: LAUNCH + 20, ts: T0 + 20, from: launcher.toLowerCase(), to: feeTaker.toLowerCase(), value: 5n * M });

    // Plain transfer to w2 -> not a buyer
    transfer(c, w1, w2, 4, 25);

    // Call at T0 + 60, b2 dumps after call
    trade(c, b2, 'sell', 3.5, 120, 30);

    const r = preCallReport(c, baseOpts({ callTs: T0 + 60, windowMin: 15, nowSec: T0 + 600 }));
    expect(r.wallets.map(w => w.wallet)).toEqual([b2, w1, b1, dev]);
    expect(r.wallets.find(w => w.wallet === feeTaker)).toBeUndefined();
    expect(r.wallets.find(w => w.wallet === w2)).toBeUndefined();

    expect(r.wallets[0]).toMatchObject({ wallet: b2, roles: ['bundle', 'sniper'], preBought: { native: 3, usd: 9000 }, postSold: { native: 3.5, usd: 10500 }, soldPct: 100, dumpedAfter: true });
    expect(r.wallets[1]).toMatchObject({ wallet: w1, roles: [], preBought: { native: 1, usd: 3000 }, firstBuySecBefore: 40 });
    expect(r.wallets[2]).toMatchObject({ wallet: b1, roles: ['bundle', 'sniper'], preBought: { native: 1, usd: 3000 }, postSold: { native: 0, usd: 0 }, firstBuySecBefore: 58 });
    expect(r.wallets[3]).toMatchObject({ wallet: dev, roles: ['dev'], preBought: { native: 0.5, usd: 1500 } });
  });

  it('slices wallet rows to limit while keeping summary counts across all pre-call buyers', () => {
    const c = launched();
    const callSec = 1000;
    for (let i = 1; i <= 5; i++) {
      const w = A(0x300 + i);
      trade(c, w, 'buy', 0.1 * i, callSec - 100 - i, 10);
      if (i <= 3) trade(c, w, 'sell', 0.2 * i, callSec + 60 + i, 10);
    }

    const r = preCallReport(c, baseOpts({ callTs: T0 + callSec, limit: 2 }));
    expect(r.preBuyers).toBe(5);
    expect(r.sellersAfter).toBe(3);
    expect(r.dumpedCount).toBe(3);
    expect(r.wallets).toHaveLength(2);
    expect(r.wallets.map(w => w.wallet)).toEqual([A(0x303), A(0x302)]);
    expect(r.preBought.native).toBeCloseTo(1.5, 6);
    expect(r.soldAfter.native).toBeCloseTo(1.2, 6);
  });

  it('handles unpriced coins, null nativeUsd, and folded history honestly', () => {
    // No trades -> no_price
    const empty = preCallReport(launched(), baseOpts());
    expect(empty.unpriced).toBe('no_price');
    expect(empty.preBuyers).toBe(0);
    expect(empty.wallets).toEqual([]);

    // Non-native unconverted quote -> quote_not_converted
    const quoted = launched({ quote: A(0x7777) });
    trade(quoted, w1, 'buy', 1, 3500, 10);
    const qr = preCallReport(quoted, baseOpts({ callTs: T0 + 3600 }));
    expect(qr.unpriced).toBe('quote_not_converted');
    expect(qr.preBuyers).toBe(0);

    // Null nativeUsd -> USD amounts are null while native amounts remain accurate
    const c = launched();
    trade(c, w1, 'buy', 1.25, 3500, 10);
    trade(c, w1, 'sell', 1.5, 3700, 5);
    const noUsd = preCallReport(c, baseOpts({ callTs: T0 + 3600, nativeUsd: null }));
    expect(noUsd.preBought).toEqual({ native: 1.25, usd: null });
    expect(noUsd.soldAfter).toEqual({ native: 1.5, usd: null });
    expect(noUsd.wallets[0]!.preBought).toEqual({ native: 1.25, usd: null });

    // Folded flows -> history.complete is false
    for (let i = 0; i < 30; i++) trade(c, A(0x400 + (i % 4)), 'buy', 0.1, 100 + i * 10, 1);
    compactFlows(c, 40);
    const folded = preCallReport(c, baseOpts({ callTs: T0 + 3600 }));
    expect(folded.history.complete).toBe(false);
  });
});
