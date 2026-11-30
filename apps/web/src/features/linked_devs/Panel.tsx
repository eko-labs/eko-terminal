import { Link } from '../../lib/Link';
import { notes, short, topLine, type LinkedDevs } from './model';
import { CoinChip, DevLink, Ties, useLinked } from './parts';
import './linked-devs.css';

/** How many linked devs, and coins per dev, the coin page shows before "Full view". */
export const PANEL_DEVS = 4, PANEL_COINS = 4;

/** The coin page's "Linked devs" panel under the chart, for the open coin's deployer. */
/** `bare`: inside a coin page section, which already titles it. */
export function LinkedDevsPanel({ coin, bare = true }: { coin: string; bare?: boolean }) {
  const { data, error, retry } = useLinked(`/v2/coins/${encodeURIComponent(coin)}/linked-devs`);
  if (error) return <section className="ld-panel" aria-label="Linked devs"><p className="t-meta" role="status">
    {error === 'limited' ? 'Too many lookups. Try again in a minute.' : 'Linked devs are unavailable.'} <button className="btn btn-sm btn-ghost" onClick={retry}>Retry</button></p></section>;
  if (!data) return <section className="ld-panel" aria-label="Linked devs" aria-busy="true"><p className="t-meta" role="status">Loading linked devs…</p></section>;
  return <LinkedDevsPanelView data={data} bare={bare} />;
}

export function LinkedDevsPanelView({ data, bare = false }: { data: LinkedDevs; bare?: boolean }) {
  const shown = data.linked.slice(0, PANEL_DEVS), more = data.linked.length - shown.length;
  return <section className="ld-panel" {...(bare ? {} : { "aria-labelledby": "ld-panel-title" })}>
    <div className="ld-head">{!bare && <h3 id="ld-panel-title">Linked devs</h3>}
      {data.dev && <span className="t-meta">Deployers tied to this coin's dev <span className="addr" title={data.dev}>{short(data.dev)}</span> by funding</span>}
      {data.dev && data.available && <Link to={`/linked/${data.dev}`} className="ld-full">Full view</Link>}</div>
    {data.linked.length > 0 && <p className="ld-top">{topLine(data.summary)}</p>}
    {shown.length > 0 && <ul className="ld-rows">{shown.map(d => <li key={d.address} className="ld-row">
      <span className="ld-who"><DevLink address={d.address} /><Ties dev={d} /></span>
      <span className="ld-coins">{d.coins.slice(0, PANEL_COINS).map(c => <CoinChip key={c.token} coin={c} />)}
        {d.launches > PANEL_COINS && <Link to={`/linked/${data.dev}`} className="t-meta">+{(d.launches - PANEL_COINS).toLocaleString('en-US')} more</Link>}</span>
    </li>)}</ul>}
    {more > 0 && <p className="t-meta"><Link to={`/linked/${data.dev}`}>{more.toLocaleString('en-US')} more linked dev{more === 1 ? '' : 's'}</Link></p>}
    {notes(data).map(n => <p key={n} className="t-meta ld-note">{n}</p>)}
  </section>;
}
