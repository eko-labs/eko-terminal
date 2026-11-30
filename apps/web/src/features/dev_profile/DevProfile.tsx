import { useEffect, useState } from 'react';
import { fetchParsed, isRateLimited } from '../../lib/api';
import { Link } from '../../lib/Link';
import { UntrustedText, VerdictChip } from '../../components/ui';
import { CHAIN_NETWORK, NETWORKS } from '@eko/shared';
import { CHAIN_COPY, launchpadLabel } from '../../copy/chain';
import { CHAIN_KEY } from '../../lib/chain';
import { playbookName } from '../../pages/terminal/radarModel';
import { DevProfileSchema, ENDED, ENDED_ORDER, short, summaryLine, when, type DevLaunch, type DevProfile } from './model';
import './dev-profile.css';

type LaunchpadId = Parameters<typeof launchpadLabel>[0];
/** The build's chain explorer (Blockscout on Robinhood Chain). */
const EXPLORER = NETWORKS[CHAIN_NETWORK[CHAIN_KEY]].explorerUrl;

/** A deployer's profile: what it launched that EKO recorded, how each launch ended (measured), and who funded it. */
export function DevProfileView({ data }: { data: DevProfile }) {
  const s = data.summary;
  return <div className="shell-page dev-page">
    <header className="page-head"><span className="eyebrow">Dev profile</span>
      <h1 className="addr dev-addr" title={data.address}>{short(data.address)}</h1>
      <p>{data.available ? summaryLine(s) : 'Launch history is not kept on this server, so there is nothing to show for this wallet.'}</p>
      <p className="t-meta dev-full"><a className="addr" href={`${EXPLORER}/address/${data.address}`} target="_blank" rel="noopener noreferrer">{data.address}</a> · Launches {CHAIN_COPY.deployerLaunches}</p>
    </header>

    {data.available && s.launches > 0 && <section className="panel" aria-labelledby="dev-ended"><div className="panel-head"><h2 id="dev-ended">How they ended</h2></div>
      <dl className="dev-stats">
        <div><dt className="t-label">Launches</dt><dd className="t-stat">{s.launches.toLocaleString('en-US')}</dd></div>
        <div><dt className="t-label">Reached Danger</dt><dd className={`t-stat${s.danger ? ' bad' : ''}`}>{s.danger.toLocaleString('en-US')}</dd></div>
        <div><dt className="t-label">Still trading</dt><dd className="t-stat">{s.stillTrading.toLocaleString('en-US')}</dd></div>
        {ENDED_ORDER.map(k => <div key={k} title={ENDED[k].detail}><dt className="t-label">{ENDED[k].label}</dt><dd className={`t-stat${ENDED[k].bad && s.ended[k] ? ' bad' : ''}`}>{s.ended[k].toLocaleString('en-US')}</dd></div>)}
      </dl>
    </section>}

    {data.available && <section className="panel" aria-labelledby="dev-launches"><div className="panel-head"><h2 id="dev-launches">Launches</h2>{s.launches > 0 && <span className="t-meta">Newest first</span>}</div>
      {data.launches.length ? <ol className="dev-launches">{data.launches.map(l => <LaunchItem key={l.token} l={l} />)}</ol>
        : <p className="panel-body t-meta">EKO has recorded no launch by this wallet.</p>}
      {data.truncated && <p className="t-meta">Showing the latest {data.launches.length.toLocaleString('en-US')}; the counts above cover all {s.launches.toLocaleString('en-US')}.</p>}
    </section>}

    {data.available && <section className="panel" aria-labelledby="dev-crew"><div className="panel-head"><h2 id="dev-crew">Funding and crew</h2></div><div className="panel-body">
      {data.funding.funders.length ? <ol className="dev-wallets" aria-label="Who funded it">{data.funding.funders.map((f, i) =>
        <li key={f.address}><span className="t-label">{i === 0 ? 'Funded by' : 'Which was funded by'}</span>
          <WalletLink address={f.address} /><span className="t-stat-inline">{plural(f.launches)}</span>
          <span className="t-meta">{f.hub ? 'A hub that funded many wallets: it links no crew.' : f.fundedAt ? when(f.fundedAt) : ''}</span></li>)}</ol>
        : <p className="t-meta">{data.funding.status === 'pending' ? 'Who funded this wallet has not been traced yet.' : CHAIN_COPY.deployerNoFunder}</p>}
      {data.crew.length ? <><h3 className="dev-sub">Crew</h3><ul className="dev-wallets" aria-label="Crew">{data.crew.map(c =>
        <li key={c.address}><span className="t-label">{c.relation === 'same_funder' ? 'Same funder' : 'Funded by this wallet'}</span>
          <WalletLink address={c.address} /><span className="t-stat-inline">{plural(c.launches)}</span></li>)}</ul></>
        : data.funding.funders.length > 0 && <p className="t-meta">No other deployer shares this funder or was paid by this wallet.</p>}
    </div></section>}

    {data.available && <details className="dev-foot"><summary className="t-meta">What the endings mean</summary>
      <dl className="dev-defs">{(['still_trading', ...ENDED_ORDER] as const).map(k => <div key={k}><dt>{ENDED[k].label}</dt><dd className="t-meta">{ENDED[k].detail}</dd></div>)}</dl>
    </details>}
    {data.available && <p className="t-meta dev-foot">Endings are measured from trades on chain. Records start {when(data.coverage.since)}; launches EKO did not watch live were rebuilt from their logs, without a sell check. A record of past launches is not a prediction.</p>}
  </div>;
}

const plural = (n: number) => `${n.toLocaleString('en-US')} launch${n === 1 ? '' : 'es'}`;
function WalletLink({ address }: { address: string }) { return <Link to={`/dev/${address}`} className="addr" title={address}>{short(address)}</Link>; }

function LaunchItem({ l }: { l: DevLaunch }) {
  const e = ENDED[l.ended];
  return <li className="dev-launch">
    <div className="dev-coin"><Link to={`/coin/${l.token}`} className="dev-sym">$<UntrustedText value={l.symbol} /></Link>
      <span className="t-meta">{launchpadLabel(l.launchpad as LaunchpadId)} · <time dateTime={l.launchedAt}>{when(l.launchedAt)}</time>{l.source === 'replay' && ' · replayed'}</span></div>
    <div className="dev-verdicts"><span className="t-label">First</span>{l.firstVerdict ? <VerdictChip level={l.firstVerdict} /> : <span className="t-meta">Not checked</span>}
      <span className="t-label">Strongest</span>{l.strongestVerdict ? <VerdictChip level={l.strongestVerdict} /> : <span className="t-meta">—</span>}
      {l.flags.length > 0 && <span className="t-meta dev-flags">{l.flags.slice(0, 3).map(f => playbookName(f.id, f.level)).join(' · ')}</span>}</div>
    <div className={`dev-ended${e.bad ? ' bad' : ''}`} title={e.detail}><span className="t-label">Ended</span><b>{e.label}</b>{l.endedAt && <span className="t-meta">{when(l.endedAt)}</span>}</div>
  </li>;
}

export default function DevProfilePage({ params }: { params: Record<string, string> }) {
  const address = params.address ?? '';
  const [data, setData] = useState<DevProfile | null>(null), [error, setError] = useState<'limited' | 'failed' | null>(null), [retry, setRetry] = useState(0);
  useEffect(() => {
    const ac = new AbortController(); setData(null); setError(null);
    void fetchParsed(`/v2/devs/${encodeURIComponent(address)}`, DevProfileSchema, { signal: ac.signal }).then(setData)
      .catch((e: unknown) => { if (!ac.signal.aborted) setError(isRateLimited(e) ? 'limited' : 'failed'); });
    return () => ac.abort();
  }, [address, retry]);
  if (error) return <div className="shell-page"><p role="alert">{error === 'limited' ? 'Too many lookups. Try again in a minute.' : 'This dev profile is unavailable.'}</p>
    <button className="btn" onClick={() => setRetry(n => n + 1)}>Retry</button></div>;
  if (!data) return <div className="shell-page"><p role="status">Loading dev profile…</p></div>;
  return <DevProfileView data={data} />;
}
