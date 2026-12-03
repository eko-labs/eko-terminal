import { useEffect, useState } from 'react';
import { erc20Abi, type Address } from 'viem';
import { API_BASE, apiUrl, MOCKS } from '../../lib/api';
import { receiptReadClient } from '../../lib/wallet';

/**
 * How much of a coin the connected wallet holds, read from the chain (balanceOf and decimals through the read-only
 * client), for selling a share of it. Mock mode (demos, films) stands in a bag worth about $850 at the shown price.
 * `decimals` turns a quote's raw amounts into tokens ("You get ≈ 1.24M FROG"); 18 until the chain says otherwise.
 */
export interface Holding { tokens: number | null; loading: boolean; noWallet: boolean; decimals?: number }
const MOCK_BAG_USD = 850;

export function useHolding(coin: string, wallet: string | undefined, priceUsd: number | undefined, refresh = 0): Holding {
  const [h, setH] = useState<Holding>({ tokens: null, loading: !!wallet, noWallet: !wallet });
  useEffect(() => {
    if (MOCKS && !wallet) { setH({ tokens: priceUsd ? MOCK_BAG_USD / priceUsd : null, loading: false, noWallet: false, decimals: 18 }); return; }
    if (!wallet) {
      setH({ tokens: null, loading: false, noWallet: true });
      // Decimals do not need a wallet: read them so a buy can say what it gets.
      let live = true;
      void receiptReadClient.readContract({ address: coin as Address, abi: erc20Abi, functionName: 'decimals' })
        .then(d => { if (live) setH(p => ({ ...p, decimals: Number(d) })); }).catch(() => {});
      return () => { live = false; };
    }
    let live = true;
    setH(p => ({ ...p, loading: true, noWallet: false }));
    const token = coin as Address, owner = wallet as Address;
    void Promise.all([
      receiptReadClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
      receiptReadClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
    ]).then(([raw, decimals]) => { if (live) setH({ tokens: Number(raw) / 10 ** Number(decimals), loading: false, noWallet: false, decimals: Number(decimals) }); })
      .catch(() => { if (live) setH({ tokens: null, loading: false, noWallet: false }); });
    return () => { live = false; };
    // The price only matters in mock mode; a new price never re-reads the chain.
  }, [coin, wallet, refresh, MOCKS ? priceUsd : 0]); // eslint-disable-line react-hooks/exhaustive-deps
  return h;
}

/**
 * The wallet's native balance (ETH on Robinhood Chain), read through the same read-only client, for "Balance 0.42 ETH"
 * and MAX. Mock mode stands in 0.42 so the demo shows the line; null while unknown or without a wallet.
 */
export const MOCK_NATIVE_BALANCE = 0.42;
export function useNativeBalance(wallet: string | undefined, refresh = 0): number | null {
  const [balance, setBalance] = useState<number | null>(null);
  useEffect(() => {
    if (MOCKS && !wallet) { setBalance(MOCK_NATIVE_BALANCE); return; }
    if (!wallet) { setBalance(null); return; }
    let live = true;
    void receiptReadClient.getBalance({ address: wallet as Address })
      .then(wei => { if (live) setBalance(Number(wei) / 1e18); })
      .catch(() => { if (live) setBalance(null); });
    return () => { live = false; };
  }, [wallet, refresh]);
  return balance;
}

/** Whole tokens, short: 1.25M, 840K, 12.5. */
export function shortTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export interface PositionPnl {
  unrealizedUsd: number;
  unrealizedPct: number;
  costUsd: number;
  realizedUsd: number;
  buys: number;
  sells: number;
}

interface PositionResponse {
  found: boolean;
  costNative: number;
  realizedNative: number;
  buys: number;
  sells: number;
  nativeUsd: number | null;
}

/**
 * Live wallet cost basis & unrealized P&L for the current coin, read from the edge's in-memory position book.
 * Only fetches when a wallet is connected and holds a positive token balance; silently returns null in mock mode
 * or on 404/error.
 */
export function usePositionPnl(
  coin: string,
  wallet: string | undefined,
  priceUsd: number | undefined,
  nativeUsd: number | null,
  tokens: number | null,
  refreshKey = 0,
): PositionPnl | null {
  const [pos, setPos] = useState<PositionResponse | null>(null);
  const active = !MOCKS && !!wallet && tokens !== null && tokens > 0;
  useEffect(() => {
    if (!active || !wallet) { setPos(null); return; }
    const ac = new AbortController();
    const url = apiUrl(API_BASE, `/coins/${encodeURIComponent(coin)}/position?wallet=${encodeURIComponent(wallet)}`);
    void fetch(url, { credentials: 'include', cache: 'no-store', signal: ac.signal })
      .then(res => (res.ok ? res.json() : null))
      .then((body: unknown) => {
        if (ac.signal.aborted) return;
        if (!body || typeof body !== 'object') { setPos(null); return; }
        const r = body as Partial<PositionResponse>;
        if (!r.found || typeof r.costNative !== 'number') { setPos(null); return; }
        setPos({
          found: true,
          costNative: r.costNative,
          realizedNative: typeof r.realizedNative === 'number' ? r.realizedNative : 0,
          buys: typeof r.buys === 'number' ? r.buys : 0,
          sells: typeof r.sells === 'number' ? r.sells : 0,
          nativeUsd: typeof r.nativeUsd === 'number' ? r.nativeUsd : null,
        });
      })
      .catch(() => { if (!ac.signal.aborted) setPos(null); });
    return () => ac.abort();
  }, [active, coin, wallet, refreshKey]);

  if (!active || !pos || !pos.found || tokens === null || !(tokens > 0) || !priceUsd || !(priceUsd > 0)) return null;
  const nUsd = nativeUsd ?? pos.nativeUsd;
  if (!nUsd || !(nUsd > 0) || !(pos.costNative > 0)) return null;
  const costUsd = pos.costNative * nUsd;
  const currentUsd = tokens * priceUsd;
  const unrealizedUsd = currentUsd - costUsd;
  const unrealizedPct = (unrealizedUsd / costUsd) * 100;
  if (!Number.isFinite(unrealizedUsd) || !Number.isFinite(unrealizedPct)) return null;
  return {
    unrealizedUsd,
    unrealizedPct,
    costUsd,
    realizedUsd: pos.realizedNative * nUsd,
    buys: pos.buys,
    sells: pos.sells,
  };
}
