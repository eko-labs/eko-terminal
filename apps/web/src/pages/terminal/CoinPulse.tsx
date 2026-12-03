import { useEffect, useState } from 'react';
import { z } from 'zod';
import { CHAIN_NETWORK, NETWORKS, type Flow } from '@eko/shared';
import { fetchParsed, MOCKS } from '../../lib/api';
import { CHAIN_KEY } from '../../lib/chain';
import { flowUsd } from './FlowBar';

/**
 * Single-row 5m tape pulse strip rendered directly above the price chart.
 * Shows 5m buy/sell count & USD + net flow, the largest 1h buyer when present, and a quiet factual chip when
 * repeat early buyers from /v2/coins/:address/smart-buyers are active on this coin. Height is reserved via CSS
 * (min-height: 36px) so updates never cause layout shift.
 */
const EXPLORER = NETWORKS[CHAIN_NETWORK[CHAIN_KEY]].explorerUrl;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const SmartBuyerSchema = z.object({
  wallet: z.string(),
  graduatedHits: z.number().int().nonnegative(),
  recentSymbols: z.array(z.string()),
  netNativeSpent: z.number(),
});

const SmartBuyersSchema = z.object({
  version: z.literal(1),
  coin: z.string(),
  asOfBlock: z.number(),
  buyers: z.array(SmartBuyerSchema),
});

type SmartBuyer = z.infer<typeof SmartBuyerSchema>;

export function CoinPulse({ address, flows }: { address: string; flows: Flow[] }) {
  const [smartBuyers, setSmartBuyers] = useState<SmartBuyer[]>([]);

  useEffect(() => {
    setSmartBuyers([]);
    if (MOCKS || !address) return;
    const ac = new AbortController();
    void fetchParsed(`/v2/coins/${encodeURIComponent(address)}/smart-buyers`, SmartBuyersSchema, {
      signal: ac.signal,
      background: true,
    })
      .then(res => {
        if (!ac.signal.aborted) setSmartBuyers(res.buyers);
      })
      .catch(() => {
        /* 404 when feature flag is off or coin not indexed yet: stay quietly hidden */
      });
    return () => ac.abort();
  }, [address]);

  const fiveMin = flows.find(f => f.window === '5m');
  const oneHour = flows.find(f => f.window === '1h');
  const a5 = fiveMin?.activity;
  const topBuyer = oneHour?.activity?.largest?.find(w => w.side === 'buy');

  const minHits = smartBuyers.length ? Math.min(...smartBuyers.map(b => b.graduatedHits)) : 0;
  const chipTitle = smartBuyers
    .map(b => `${short(b.wallet)} · ${b.graduatedHits} early grads${b.recentSymbols.length ? ` (${b.recentSymbols.slice(0, 3).join(', ')})` : ''}`)
    .join('\n');

  return (
    <div className="coin-pulse" role="region" aria-label="5-minute trading pulse">
      <span className="coin-pulse-kicker">5m pulse</span>
      {!fiveMin ? (
        <span className="coin-pulse-item muted">Reading 5m tape…</span>
      ) : !a5 ? (
        <span className="coin-pulse-item muted">5m flow unavailable</span>
      ) : a5.buys + a5.sells === 0 ? (
        <span className="coin-pulse-item muted">No trades in 5m</span>
      ) : (
        <>
          <span className="coin-pulse-item">
            <span className="coin-pulse-buy">Buys</span>
            <b className="num">{a5.buys}</b>
            <span className="muted num">({flowUsd(a5.buyUsd)})</span>
          </span>
          <span className="coin-pulse-item">
            <span className="coin-pulse-sell">Sells</span>
            <b className="num">{a5.sells}</b>
            <span className="muted num">({flowUsd(a5.sellUsd)})</span>
          </span>
          <span className="coin-pulse-item">
            <span className="muted">Net</span>
            <b className={`num${a5.netUsd > 0 ? ' up' : a5.netUsd < 0 ? ' down' : ''}`}>
              {a5.netUsd > 0 ? '+' : ''}
              {flowUsd(a5.netUsd)}
            </b>
          </span>
        </>
      )}
      {topBuyer && (
        <span className="coin-pulse-item coin-pulse-top">
          <span className="muted">Top 1h buyer</span>
          <a
            className="addr"
            href={`${EXPLORER}/address/${topBuyer.wallet}`}
            target="_blank"
            rel="noopener noreferrer"
            title={topBuyer.wallet}
          >
            {short(topBuyer.wallet)}
          </a>
          <b className="num">{flowUsd(topBuyer.usd)}</b>
        </span>
      )}
      {smartBuyers.length > 0 && (
        <span className="coin-pulse-chip" title={chipTitle}>
          {smartBuyers.length} repeat early {smartBuyers.length === 1 ? 'buyer' : 'buyers'} ({minHits}+ grads)
        </span>
      )}
    </div>
  );
}
