import { useEffect, useState } from 'react';
import { Link } from '../../lib/Link';
import { fetchParsed, MOCKS } from '../../lib/api';
import { formatAge, formatCompactUsd } from '../../lib/format';
import { amount, CoinSellsSchema, mainRole, pct, ROLE_META, shortAddress, type CoinSell, type CoinSells as CoinSellsData } from './model';
import { GlanceTile } from '../../components/GlanceTile';
import './dev-sells.css';

// Mock mode (demos, update films) refreshes faster.
const REFRESH_MS = MOCKS ? 5000 : 15_000;
const SHOWN = 6;

/** One sell: who (role and wallet), how much of supply and of what it held, the size and when. */
export function SellRow({ s, native, nowSec }: { s: CoinSell; native: string; nowSec: number }) {
  const role = mainRole(s.roles);
  return <li className="ds-row">
    <span className={`ds-role ${role}`} title={ROLE_META[role].hint}>{ROLE_META[role].word}</span>
    <Link className="ds-wallet" to={`/scan/${s.wallet}`} title={s.wallet}>{shortAddress(s.wallet)}</Link>
    <span className="ds-what">sold <b>{pct(s.soldShare)}</b> of supply · {s.ofPosition >= 0.995 ? 'all it held' : `${pct(s.ofPosition)} of its bag`}</span>
    <span className="ds-size">{amount(s.native)} {native}{s.usd !== null ? ` (${formatCompactUsd(s.usd)})` : ''}</span>
    <time dateTime={new Date(s.ts * 1000).toISOString()}>{formatAge(nowSec - s.ts)} ago</time>
  </li>;
}

/** The coin page's "Dev and insider sells": a short list under the chart, closed until opened. */
export function SellsPanel({ data, nowSec }: { data: CoinSellsData; nowSec: number }) {
  const n = data.rows.length, latest = data.rows[0];
  return <details className="ds-coin">
    <summary><span className="ds-coin-title">Dev and insider sells</span>
      <span className="ds-coin-sum">{latest ? `${n === 1 ? '1 sell' : `${n} sells`} · latest ${formatAge(nowSec - latest.ts)} ago` : 'none yet'}</span></summary>
    {n ? <ol className="ds-rows">{data.rows.slice(0, SHOWN).map(s => <SellRow key={`${s.tx}:${s.wallet}`} s={s} native={data.native} nowSec={nowSec} />)}</ol>
      : <p className="ds-note">No sells of {pct(data.minShare)} of supply or more by the dev, wallets tied to it, launch snipers or bundled buyers while EKO has followed this coin.</p>}
    <p className="ds-note">{data.dev.sells ? `The dev sold ${pct(data.dev.soldShare)} of supply in ${data.dev.sells === 1 ? '1 sell' : `${data.dev.sells} sells`}.` : 'The dev has not sold.'}
      {data.unavailable.includes('funding') ? ' Wallets tied to the dev by funding are not traced here.' : ''} <Link to="/dev-sells">Dev sell alerts</Link></p>
  </details>;
}

// The glance tile and the Who's in section read the same answer: one request per coin at a time.
const inflight = new Map<string, Promise<CoinSellsData>>();
function loadSells(coin: string): Promise<CoinSellsData> {
  const key = coin.toLowerCase(), running = inflight.get(key);
  if (running) return running;
  const p = fetchParsed(`/v2/coins/${encodeURIComponent(coin)}/dev-sells`, CoinSellsSchema, { background: true }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
/** The coin's dev and insider sells, refreshed while the page is visible. */
export function useCoinSells(coin: string) {
  const [data, setData] = useState<CoinSellsData | null>(null), [nowSec, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    setData(null);
    let live = true;
    const load = () => { setNow(Math.floor(Date.now() / 1000)); loadSells(coin).then(d => { if (live) setData(d); }).catch(() => { /* quiet: stays as it was */ }); };
    load();
    const timer = setInterval(() => { if (typeof document === 'undefined' || document.visibilityState === 'visible') load(); }, REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [coin]);
  return { data, nowSec };
}

/** The coin page's Who's in section: the dev's selling in one sentence, then the sells. */
export function CoinSells({ coin }: { coin: string }) {
  const { data, nowSec } = useCoinSells(coin);
  if (!data) return null;
  const n = data.rows.length;
  return <div className="ds-coin ds-section">
    <p className="sec-lead">{data.dev.sells ? `The dev sold ${pct(data.dev.soldShare)} of supply in ${data.dev.sells === 1 ? '1 sell' : `${data.dev.sells} sells`}.` : 'The dev has not sold.'}
      {' '}{n ? `${n === 1 ? '1 sell' : `${n} sells`} by the dev and insiders, the latest ${formatAge(nowSec - data.rows[0]!.ts)} ago.` : 'No insider sells so far.'}</p>
    {n > 0 && <ol className="ds-rows">{data.rows.slice(0, SHOWN).map(s => <SellRow key={`${s.tx}:${s.wallet}`} s={s} native={data.native} nowSec={nowSec} />)}</ol>}
    <p className="ds-note">Counts sells of {pct(data.minShare)} of supply or more by the dev, wallets tied to it, launch snipers and bundles. {data.unavailable.includes('funding') ? 'Wallets tied to the dev by funding are not traced here. ' : ''}<Link to="/dev-sells">Dev sell alerts</Link></p>
  </div>;
}

/** The glance tile: how much the dev and its insiders have sold. */
export function DevSellsTile({ coin }: { coin: string }) {
  const { data, nowSec } = useCoinSells(coin);
  if (!data) return <GlanceTile label="Dev sells" value="" loading />;
  const n = data.rows.length, insiders = data.rows.reduce((a, s) => a + s.soldShare, 0);
  const tone = data.dev.soldShare >= 0.05 || insiders >= 0.1 ? 'bad' : n ? 'watch' : 'good';
  return <GlanceTile gauge={(data.dev.sells ? data.dev.soldShare : insiders) * 100} label="Dev sells" value={data.dev.sells ? pct(data.dev.soldShare) : n ? `${n} sell${n === 1 ? '' : 's'}` : 'None'} tone={tone}
    line={data.dev.sells ? `of supply sold by the dev${n > data.dev.sells ? ' and insiders' : ''}` : n ? `insiders sold ${pct(insiders)}, latest ${formatAge(nowSec - data.rows[0]!.ts)} ago` : 'The dev and insiders hold'}
    target={{ tab: "Who's in", section: 'dev-sells' }} />;
}
export default CoinSells;
