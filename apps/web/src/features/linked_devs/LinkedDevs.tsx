import { Link } from '../../lib/Link';
import { UntrustedText, VerdictChip } from '../../components/ui';
import { launchpadLabel } from '../../copy/chain';
import { notes, OUTCOME, short, TIE, topLine, when, type LinkedDev, type LinkedDevs } from './model';
import { DevLink, OutcomeChip, Ties, useLinked } from './parts';
import './linked-devs.css';

type LaunchpadId = Parameters<typeof launchpadLabel>[0];
const OUTCOME_ORDER = ['rugged', 'dumped', 'honeypot', 'survived', 'none'] as const;

/** The full view: every deployer tied to a dev by funding, each with its coins and how they ended. */
export function LinkedDevsView({ data }: { data: LinkedDevs }) {
  const f = data.funding;
  return <div className="shell-page ld-page">
    <header className="page-head"><span className="eyebrow">Linked devs</span>
      <h1 className="addr ld-addr" title={data.dev ?? undefined}>{data.dev ? short(data.dev) : 'Unknown dev'}</h1>
      <p>{data.available && data.linked.length ? topLine(data.summary) : 'Deployers tied to this dev by funding, and how their coins ended.'}</p>
      {data.available && data.dev && <p className="t-meta ld-funding">{f.funder
        ? <>Funded by <DevLink address={f.funder} />{f.fundedAt && <> · {when(f.fundedAt)}</>}{f.status === 'hub' && ' · a hub'}</>
        : f.status === 'pending' ? 'Funder not traced yet' : 'No traced funder'} · {data.devLaunches.toLocaleString('en-US')} launch{data.devLaunches === 1 ? '' : 'es'} by this dev</p>}
    </header>
    {notes(data).map(n => <p key={n} className="t-meta ld-note">{n}</p>)}
    {data.linked.map(d => <LinkedDevSection key={d.address} dev={d} />)}
    {data.available && <details className="ld-foot"><summary className="t-meta">What the links and outcomes mean</summary>
      <dl className="ld-defs">{(Object.keys(TIE) as (keyof typeof TIE)[]).map(t => <div key={t}><dt>{TIE[t].label}</dt><dd className="t-meta">{TIE[t].detail}</dd></div>)}
        {OUTCOME_ORDER.map(k => <div key={k}><dt>{OUTCOME[k].label}</dt><dd className="t-meta">{OUTCOME[k].detail}</dd></div>)}</dl>
    </details>}
    {data.available && <p className="t-meta ld-foot">Links come only from who first paid each wallet, as EKO traced it; a hub that paid many wallets links no one.
      Outcomes are measured from trades on chain. Records start {when(data.coverage.since)}. A record of past launches is not a prediction.</p>}
  </div>;
}

function LinkedDevSection({ dev }: { dev: LinkedDev }) {
  const o = dev.outcomes;
  return <section className="panel ld-dev" aria-label={`Linked dev ${dev.address}`}>
    <div className="panel-head"><span className="ld-who"><DevLink address={dev.address} /><Ties dev={dev} /></span>
      <span className="t-meta">{dev.launches.toLocaleString('en-US')} coin{dev.launches === 1 ? '' : 's'} · {OUTCOME_ORDER.filter(k => o[k]).map(k => `${o[k]} ${OUTCOME[k].label.toLowerCase()}`).join(' · ')}</span></div>
    <ol className="ld-launches">{dev.coins.map(c => <li key={c.token} className="ld-launch">
      <div className="ld-coin-col"><Link to={`/coin/${c.token}`} className="ld-sym">$<UntrustedText value={c.symbol} /></Link>
        <span className="t-meta">{launchpadLabel(c.launchpad as LaunchpadId)} · <time dateTime={c.launchedAt}>{when(c.launchedAt)}</time></span></div>
      <div className="ld-verdicts"><span className="t-label">First</span>{c.firstVerdict ? <VerdictChip level={c.firstVerdict} /> : <span className="t-meta">Not checked</span>}
        <span className="t-label">Now</span>{c.verdict ? <VerdictChip level={c.verdict} /> : <span className="t-meta">—</span>}</div>
      <div className="ld-ended"><OutcomeChip coin={c} /></div>
    </li>)}</ol>
    {dev.truncated && <p className="t-meta">Showing the latest {dev.coins.length.toLocaleString('en-US')} of {dev.launches.toLocaleString('en-US')} coins; the counts above cover all.</p>}
  </section>;
}

export default function LinkedDevsPage({ params }: { params: Record<string, string> }) {
  const address = params.address ?? '';
  const { data, error, retry } = useLinked(`/v2/linked-devs/${encodeURIComponent(address)}`);
  if (error) return <div className="shell-page"><p role="alert">{error === 'limited' ? 'Too many lookups. Try again in a minute.' : 'Linked devs are unavailable for this wallet.'}</p>
    <button className="btn" onClick={retry}>Retry</button></div>;
  if (!data) return <div className="shell-page"><p role="status">Loading linked devs…</p></div>;
  return <LinkedDevsView data={data} />;
}
