import { useEffect, useState } from 'react';
import { fetchParsed, isRateLimited } from '../../lib/api';
import { Link } from '../../lib/Link';
import { UntrustedText } from '../../components/ui';
import { LinkedDevsSchema, OUTCOME, outcomeOf, short, TIE, type LinkedCoin, type LinkedDev, type LinkedDevs } from './model';

/** A coin's outcome as a small chip: red for rugged, honeypot and dumped. */
export function OutcomeChip({ coin }: { coin: Pick<LinkedCoin, 'outcome' | 'outcomeHorizon'> }) {
  const o = OUTCOME[outcomeOf(coin)];
  const title = coin.outcome && coin.outcomeHorizon === '1h' ? `${o.detail} Measured at 1 hour; the 24-hour outcome is not in yet.` : o.detail;
  return <span className={`ld-chip${o.bad ? ' bad' : coin.outcome ? ' done' : ''}`} title={title}>{o.label}</span>;
}

/** "$SYMBOL" linking to the coin's page, with its outcome chip. */
export function CoinChip({ coin }: { coin: LinkedCoin }) {
  return <span className="ld-coin"><Link to={`/coin/${coin.token}`} className="ld-sym" title={coin.token}>$<UntrustedText value={coin.symbol} /></Link><OutcomeChip coin={coin} /></span>;
}

export function DevLink({ address }: { address: string }) {
  return <Link to={`/linked/${address}`} className="addr" title={address}>{short(address)}</Link>;
}

export function Ties({ dev }: { dev: LinkedDev }) {
  return <span className="ld-ties">{dev.ties.map(t => <span key={t} className="t-label" title={TIE[t].detail}>{TIE[t].label}</span>)}</span>;
}

/** Fetch a linked-devs answer; `error` is 'limited' on a 429. */
export function useLinked(path: string | null) {
  const [data, setData] = useState<LinkedDevs | null>(null), [error, setError] = useState<'limited' | 'failed' | null>(null), [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!path) return;
    const ac = new AbortController(); setData(null); setError(null);
    void fetchParsed(path, LinkedDevsSchema, { signal: ac.signal }).then(setData)
      .catch((e: unknown) => { if (!ac.signal.aborted) setError(isRateLimited(e) ? 'limited' : 'failed'); });
    return () => ac.abort();
  }, [path, retry]);
  return { data, error, retry: () => setRetry(n => n + 1) };
}
