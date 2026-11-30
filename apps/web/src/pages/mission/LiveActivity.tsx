import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentActivity, AgentCall, RadarRow } from '@eko/shared';
import { ApiError } from '../../lib/api';
import { loadActivity } from '../../lib/mission';
import { fetchCoinRow } from '../../lib/coinRow';
import { applyCall, BAND_LABEL, callLine, emptyActivity, linkStatus, localMidnight } from '../../lib/agentActivity';
import { useShell } from '../../store/shell';
import { LedMatrix } from '../../components/ui/Led';
import { Spark } from '../../components/ui/charts';
import { UntrustedText, VerdictChip } from '../../components/ui';
import { Link } from '../../lib/Link';
import { AGENT_LIVE as LIVE } from '../../copy/mission';
import { ScorePixels } from '../terminal/CoinScore';
import { Decision } from './parts';
import { IconArrow, IconPause, IconPlay, IconX } from '../../components/icons';
import { age, marketCapOf, pct, usd } from '../terminal/radarModel';
import '../terminal/radar.css';

/** A new row's sparkle plays this long, then the row is like the others. */
const FRESH_MS = 4000;
/** Coins in the "working on" strip, like the Radar's Hot right now. */
const TILES = 3;

/** The status line: a blue pulse while the agent is calling (last call under a minute ago), a still dot when idle. */
export function LinkLine({ lastCallAt, now }: { lastCallAt: string | null; now: number }) {
  const s = linkStatus(lastCallAt, now);
  return <p className={`mc-link-status is-${s.state}`} role="status">{s.state === 'connected' ? <LedMatrix pattern="pulse" size={14} /> : <i className="mc-link-dot" aria-hidden="true" />}<span>{s.label}</span></p>;
}

const time = (ts: string) => new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const money = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
type Coin = NonNullable<AgentCall['coin']>;

/** What a call did, as the Radar marks a row: blue shimmer when EKO let it through, ember when it stopped a Danger coin. */
function heatOf(call: AgentCall): string {
  if (call.trade || call.preflight?.decision === 'allow') return 'h-hot mk-shimmer-1';
  if (call.preflight?.decision === 'deny') return call.coin?.verdict === 'danger' ? 'h-avoid mk-ember-1' : 'h-avoid';
  return '';
}

/** One coin the agent is working: its newest call, how often it came back, the last decision and size. */
export interface Working { coin: Coin; last: AgentCall; calls: number; decision?: AgentCall['preflight']; prepared?: AgentCall['trade'] }
export function workingOn(calls: readonly AgentCall[], n = TILES): Working[] {
  const out = new Map<string, Working>();
  for (const call of calls) {
    if (!call.coin) continue;
    const k = call.coin.address.toLowerCase();
    let w = out.get(k);
    if (!w) { if (out.size >= n) continue; w = { coin: call.coin, last: call, calls: 0 }; out.set(k, w); }
    w.calls++;
    if (!w.decision && call.preflight) w.decision = call.preflight;
    if (!w.prepared && call.trade) w.prepared = call.trade;
  }
  return [...out.values()];
}

function Tile({ w, row, fresh }: { w: Working; row?: RadarRow | null; fresh: boolean }) {
  const { coin: c, decision: d } = w, blocked = d?.decision === 'deny';
  const heat = w.prepared || d?.decision === 'allow' ? ' mk-shimmer-2' : blocked && c.verdict === 'danger' ? ' mk-ember-2' : '';
  const result = w.prepared ? 'Prepared' : d ? ({ allow: 'Allowed', deny: 'Blocked', needs_approval: 'Sent to you' } as Record<string, string>)[d.decision] ?? d.decision : 'Watching';
  return <Link to={`/coin/${c.address}`} className={'htile mca-tile' + heat + (blocked ? ' is-blocked' : '') + (fresh ? ' is-fresh' : '')}>
    <span className="htile-top"><span className="htile-sym">{c.symbol ? <>$<UntrustedText value={c.symbol} /></> : <span className="addr">{c.address.slice(0, 6)}…{c.address.slice(-4)}</span>}</span>
      <span className="htile-tags">{c.verdict && <VerdictChip level={c.verdict} />}</span></span>
    <span className="htile-spark">{row?.spark8h?.length ? <Spark series={row.spark8h} height={46} label="Price, last 8 hours" /> : <span className="mca-tile-nospark" aria-hidden="true" />}</span>
    <span className="htile-facts">
      {c.score !== undefined && c.band ? <span className={'htile-score score-' + c.band}>Score<b className="num">{c.score}</b><small className="score-word">{BAND_LABEL[c.band] ?? c.band}</small></span> : <span>Score<b>—</b></span>}
      <span>Calls<b className="num">{w.calls}</b><small>{time(w.last.ts)}</small></span>
      <span>Last<b className={'mca-result r-' + (w.prepared ? 'trade' : d?.decision ?? 'watch')}>{result}</b>{d && <small className="num">{d.side === 'sell' ? 'Sell' : 'Buy'} {money(d.notionalUsd)}</small>}</span>
    </span>
  </Link>;
}

const coinName = (c: Coin) => c.symbol ? <>$<UntrustedText value={c.symbol} /></> : <span className="addr">{c.address.slice(0, 6)}…{c.address.slice(-4)}</span>;
const stop = (e: React.SyntheticEvent) => e.stopPropagation();

function CallRow({ call, fresh, selected, onSelect }: { call: AgentCall; fresh: boolean; selected: boolean; onSelect?: (id: string) => void }) {
  const line = callLine(call), c = call.coin;
  return <tr className={'mca-call ' + heatOf(call) + (call.ok ? '' : ' is-error') + (fresh ? ' pulse is-fresh' : '') + (selected ? ' sel' : '')} data-call-id={call.id}
    tabIndex={onSelect ? 0 : undefined} aria-selected={onSelect ? selected : undefined}
    onClick={onSelect ? () => onSelect(call.id) : undefined} onKeyDown={onSelect ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(call.id); } } : undefined}>
    <td className="c-time num"><time dateTime={call.ts}>{time(call.ts)}</time></td>
    <td className="c-tool"><span className="mca-led">{fresh ? <LedMatrix pattern="sparkle" size={14} cycles={3} /> : <i aria-hidden="true" />}</span><code>{call.tool}</code></td>
    <td className="c-what"><b>{line.title}</b>
      {line.detail && <span className="mca-why">{line.detail}</span>}
      {call.journal?.text && <span className="mca-note"><UntrustedText value={call.journal.text} /></span>}</td>
    <td className="c-coin">{c ? <Link to={`/coin/${c.address}`} className="rt-sym mca-coinlink" onClick={stop}>{coinName(c)}</Link> : <span className="mca-none">—</span>}</td>
    <td className="c-score r">{c?.score !== undefined && c.band ? <span className={'rt-score score-' + c.band}><span className="sr-only">{LIVE.score(c.score, BAND_LABEL[c.band] ?? c.band)}</span><span className="rt-score-top" aria-hidden="true"><b className="num">{c.score}</b><span className="score-word">{BAND_LABEL[c.band] ?? c.band}</span></span><ScorePixels value={c.score} band={c.band} /></span> : null}</td>
    <td className="c-guard">{c?.verdict && <VerdictChip level={c.verdict} />}</td>
    <td className="c-result r">{call.preflight ? <Decision decision={call.preflight.decision} /> : call.trade ? <span className="mca-result r-trade">Prepared</span> : call.ok ? null : <span className="mca-result r-deny">Failed</span>}</td>
  </tr>;
}

const COUNTS: [keyof AgentActivity['today'], string][] = [['calls', LIVE.calls], ['checks', LIVE.checks], ['allowed', LIVE.allowed], ['denied', LIVE.denied], ['needsApproval', LIVE.needsApproval], ['prepared', LIVE.prepared], ['notes', LIVE.notes]];

/** The feed's freeze: why it is held (a click, a hover, the Pause button), how many calls wait, and the controls. */
export interface Freeze { paused: boolean; held: 'pause' | 'look' | null; pending: number; toggle: () => void; catchUp: () => void; hover: (on: boolean) => void }

/**
 * The live activity section (pure: the loader below feeds it), in the Radar's two shapes: the coins the agent is working
 * as Hot-right-now tiles, then every call as All-coins rows with the same heat (blue shimmer for what EKO let through,
 * ember for a Danger coin it stopped). Rows open the inspector; coins open their page.
 */
export function LiveActivityPanel({ activity, now, fresh = new Set(), unavailable = false, rows = {}, calls = activity.calls, selected = null, onSelect, freeze }: { activity: AgentActivity; now: number; fresh?: ReadonlySet<string>; unavailable?: boolean; rows?: Readonly<Record<string, RadarRow | null>>; calls?: readonly AgentCall[]; selected?: string | null; onSelect?: (id: string) => void; freeze?: Freeze }) {
  const live = linkStatus(activity.lastCallAt, now).state, working = workingOn(calls);
  return <section className={'mc-liveact mca-live is-' + live + (freeze?.held ? ' is-frozen' : '')} aria-labelledby="mca-live-h">
    <div className="sec-head"><h2 id="mca-live-h">{LIVE.live}</h2><LinkLine lastCallAt={activity.lastCallAt} now={now} />
      {freeze && <button type="button" className={'btn btn-sm mca-freeze' + (freeze.paused ? ' on' : '')} aria-pressed={freeze.paused} onClick={freeze.toggle}>{freeze.paused ? <IconPlay /> : <IconPause />}{freeze.paused ? LIVE.resume : LIVE.pause}</button>}
      <span className="sub">{unavailable ? LIVE.unavailable : <>{LIVE.liveNote} {onSelect && LIVE.clickHint}</>}</span></div>
    {working.length > 0 && <div className="hot-grid mca-tiles" aria-label={LIVE.workingOn}>{working.map((w) => <Tile key={w.coin.address} w={w} row={rows[w.coin.address.toLowerCase()]} fresh={fresh.has(w.last.id)} />)}</div>}
    <div className="mca-board">
      <dl className="mc-today" aria-label={LIVE.today}>{COUNTS.map(([k, label]) => <div key={k} className={'t-' + k}><dt>{label}</dt><dd className="num">{activity.today[k]}</dd></div>)}</dl>
      {freeze?.held && <div className="mca-freezebar" role="status"><span className="mca-freezedot" aria-hidden="true" />{freeze.held === 'look' && !freeze.paused ? LIVE.pausedLook : LIVE.pausedHere}
        {freeze.pending > 0 && <button type="button" className="mca-catchup" onClick={freeze.catchUp}><b className="num">{LIVE.newCalls(freeze.pending)}</b>{LIVE.showNew}<span aria-hidden="true">↑</span></button>}</div>}
      {calls.length ? <div className="rt-wrap mca-calls" onMouseEnter={freeze ? () => freeze.hover(true) : undefined} onMouseLeave={freeze ? () => freeze.hover(false) : undefined}>
        <table className="rt mca-rt"><thead><tr><th>Time</th><th>Tool</th><th>What it did</th><th>Coin</th><th className="r c-score">Score</th><th className="c-guard">Guard</th><th className="r">Result</th></tr></thead>
        <tbody>{calls.slice(0, 60).map((c) => <CallRow key={c.id} call={c} fresh={fresh.has(c.id)} selected={selected === c.id} {...(onSelect ? { onSelect } : {})} />)}</tbody></table></div>
        : !unavailable && <p className="mc-calls-empty"><LedMatrix pattern="scan" size={14} />{LIVE.none}</p>}
    </div>
  </section>;
}

/** One fact in the inspector: a mono label over a figure. */
const Fact = ({ label, children, tone = '' }: { label: string; children: ReactNode; tone?: string }) => <div className={'mca-fact ' + tone}><dt>{label}</dt><dd>{children}</dd></div>;

/**
 * The inspector: one call laid out in full (what it did, why, the order's sizes, the note or error), the coin as EKO
 * sees it now with a link to its page, and the agent's other calls on that coin. The feed stays paused while it is open.
 */
export function CallInspector({ call, calls, row, onSelect, onClose }: { call: AgentCall; calls: readonly AgentCall[]; row?: RadarRow | null; onSelect: (id: string) => void; onClose: () => void }) {
  const line = callLine(call), c = call.coin, p = call.preflight, t = call.trade;
  const same = c ? calls.filter((x) => x.coin?.address.toLowerCase() === c.address.toLowerCase()) : [];
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, [call.id]);
  const cap = row ? marketCapOf(row) : undefined;
  return <aside className={'mca-insp ' + heatOf(call)} role="dialog" aria-label={LIVE.inspect}>
    <div className="mca-insp-head"><span className="mca-insp-kicker"><code>{call.tool}</code><time className="num" dateTime={call.ts}>{time(call.ts)}</time>{call.ms !== undefined && <span className="num">{call.ms} ms</span>}</span>
      <button ref={closeRef} type="button" className="btn btn-ghost btn-sm mca-insp-close" onClick={onClose} aria-label={LIVE.close}><IconX /></button></div>
    <h3 className="mca-insp-title">{line.title}</h3>
    {p && <p className="mca-insp-decision"><Decision decision={p.decision} /></p>}
    {(p?.reasons.length || line.detail) ? <section className="mca-insp-sec"><h4>{LIVE.why}</h4>{p?.reasons.length ? <ul className="mca-insp-why">{p.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul> : <p>{line.detail}</p>}</section> : null}
    {(p || t) && <section className="mca-insp-sec"><h4>{LIVE.order}</h4><dl className="mca-facts">
      <Fact label={LIVE.side}>{(p?.side ?? t?.side) === 'sell' ? 'Sell' : 'Buy'}</Fact>
      <Fact label={LIVE.size}><span className="num">{money(p?.notionalUsd ?? t?.amountUsd ?? 0)}</span></Fact>
      {t?.amountIn && <Fact label={LIVE.amountIn}><span className="num addr">{t.amountIn}</span></Fact>}
      {t?.minOut && <Fact label={LIVE.minOut}><span className="num addr">{t.minOut}</span></Fact>}
      {t?.approvals ? <Fact label={LIVE.approvals}><span className="num">{t.approvals}</span></Fact> : null}
    </dl></section>}
    {call.journal?.text && <section className="mca-insp-sec"><h4>{LIVE.note}</h4><p className="mca-insp-note"><UntrustedText value={call.journal.text} /></p></section>}
    {!call.ok && call.error && <section className="mca-insp-sec"><h4>{LIVE.error}</h4><p className="mca-insp-error">{call.error}</p></section>}
    <section className="mca-insp-sec"><h4>{LIVE.coin}</h4>
      {c ? <Link to={`/coin/${c.address}`} className={'mca-insp-coin' + (c.verdict === 'danger' ? ' is-danger' : '')}>
        <span className="mca-insp-coin-top"><span className="mca-insp-sym">{coinName(c)}</span>{c.verdict && <VerdictChip level={c.verdict} />}</span>
        {row?.name?.text && <span className="mca-insp-name"><UntrustedText value={row.name} /></span>}
        <span className="mca-insp-spark">{row?.spark8h?.length ? <Spark series={row.spark8h} height={56} label="Price, last 8 hours" /> : <span className="mca-tile-nospark" aria-hidden="true" />}</span>
        <dl className="mca-facts">
          {c.score !== undefined && c.band && <Fact label="Score" tone={'score-' + c.band}><span className="num mca-band">{c.score}</span> <small className="score-word">{BAND_LABEL[c.band]}</small></Fact>}
          {cap !== undefined && <Fact label={LIVE.mcap}><span className="num">{usd(cap)}</span></Fact>}
          {row && <Fact label={LIVE.liquidity}><span className="num">{usd(row.liquidityUsd)}</span></Fact>}
          {row && <Fact label={LIVE.change1h} tone={row.change1hPct >= 0 ? 'up' : 'down'}><span className="num">{pct(row.change1hPct)}</span></Fact>}
          {row && <Fact label={LIVE.exit1k}><span className="num">{row.exitCost1kPct.toFixed(1)}%</span></Fact>}
          {row && <Fact label={LIVE.ageLabel}><span className="num">{age(row.ageSec)}</span></Fact>}
        </dl>
        <span className="mca-insp-open">{LIVE.openCoin}<IconArrow /></span>
      </Link> : <p className="muted">{LIVE.noCoin}</p>}
    </section>
    {same.length > 1 && <section className="mca-insp-sec"><h4>{LIVE.onThisCoin} <span className="num muted">{same.length}</span></h4><ol className="mca-insp-trail">{same.slice(0, 12).map((x) => <li key={x.id} className={(x.id === call.id ? 'on ' : '') + heatOf(x)}><button type="button" onClick={() => onSelect(x.id)}><time className="num">{time(x.ts)}</time><span>{callLine(x).title}</span>{x.preflight && <Decision decision={x.preflight.decision} />}</button></li>)}</ol></section>}
    <p className="mca-insp-keys">{LIVE.keys}</p>
  </aside>;
}

/** Loads the agent's activity since local midnight, then folds in every call its owner's `agents` socket pushes. */
export function LiveActivity({ agentId, now, onLastCall }: { agentId: string; now: number; onLastCall?: (at: string) => void }) {
  const rt = useShell((s) => s.realtime);
  const [activity, setActivity] = useState<AgentActivity>(() => emptyActivity(localMidnight(Date.now())));
  const [unavailable, setUnavailable] = useState(false), [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [rows, setRows] = useState<Record<string, RadarRow | null>>({});
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => { for (const t of timers.current) clearTimeout(t); }, []);
  useEffect(() => {
    const c = new AbortController(), since = localMidnight(Date.now());
    const load = async () => {
      try {
        const page = await loadActivity(agentId, since, c.signal);
        if (!c.signal.aborted) { setActivity((old) => old.calls.reduce(applyCall, page)); setUnavailable(false); }
      } catch (e) {
        if (c.signal.aborted || (e as Error).name === 'AbortError') return;
        if (e instanceof ApiError && e.status === 404) setUnavailable(true);
      }
    };
    void load();
    const off = rt?.subscribe('agents', (e) => {
      if (e.kind !== 'call' || e.data.agentId !== agentId) return;
      const id = e.data.id;
      setActivity((a) => applyCall(a, e.data));
      setFresh((s) => new Set(s).add(id));
      const t = setTimeout(() => { timers.current.delete(t); setFresh((s) => { const n = new Set(s); n.delete(id); return n; }); }, FRESH_MS);
      timers.current.add(t);
    }, load);
    return () => { c.abort(); off?.(); };
  }, [rt, agentId]);
  useEffect(() => { if (activity.lastCallAt) onLastCall?.(activity.lastCallAt); }, [activity.lastCallAt, onLastCall]);

  // The freeze: while the Pause button is on, the pointer is over the calls, or a call is open, the list holds still and
  // new calls wait above it (counted), so a row never moves under the reader.
  const [paused, setPaused] = useState(false), [hovering, setHovering] = useState(false), [selected, setSelected] = useState<string | null>(null);
  const held = paused ? 'pause' as const : hovering || selected ? 'look' as const : null;
  const [snap, setSnap] = useState<AgentCall[] | null>(null);
  const latest = useRef(activity.calls); latest.current = activity.calls;
  useEffect(() => { setSnap((s) => held ? s ?? latest.current : null); }, [held]);
  const shown = snap ?? activity.calls;
  const pending = snap ? Math.max(0, activity.calls.findIndex((c) => c.id === snap[0]?.id)) : 0;
  const freeze: Freeze = { paused, held, pending, toggle: () => setPaused((v) => !v), catchUp: () => setSnap(latest.current), hover: setHovering };
  const call = selected ? activity.calls.find((c) => c.id === selected) ?? null : null;

  // The inspector's keys: arrows step through the list as shown, Escape closes.
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setSelected(null); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const i = shown.findIndex((c) => c.id === selected), next = shown[i + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) { e.preventDefault(); setSelected(next.id); document.querySelector(`[data-call-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' }); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, shown]);

  // Coin rows for the tiles' and the inspector's price lines, each read once.
  const wanted = useMemo(() => [...new Set([...workingOn(shown).map((w) => w.coin.address.toLowerCase()), ...(call?.coin ? [call.coin.address.toLowerCase()] : [])])].join(','), [shown, call]);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const a of wanted ? wanted.split(',') : []) {
      if (asked.current.has(a)) continue;
      asked.current.add(a);
      void fetchCoinRow(a).then((row) => setRows((r) => ({ ...r, [a]: row }))).catch(() => undefined);
    }
  }, [wanted]);
  return <>
    <LiveActivityPanel activity={activity} now={now} fresh={fresh} unavailable={unavailable} rows={rows} calls={shown} selected={selected} onSelect={(id) => setSelected((s) => s === id ? null : id)} freeze={freeze} />
    {call && <CallInspector call={call} calls={activity.calls} row={call.coin ? rows[call.coin.address.toLowerCase()] : undefined} onSelect={setSelected} onClose={() => setSelected(null)} />}
  </>;
}
