import { riskModeLabel } from '../../copy/shell';
import { MISSION_LABELS as L, MISSION_TEXT as T, POLICY_FIELDS } from '../../copy/mission';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AgentDetailSchema, AgentSchema, type AgentDetail as Detail, type ApiKeyInfo, type Flags, type JournalEntry, type Policy } from '@eko/shared';
import type { demoConnections } from '../../mocks/demo/mission';
import type { z } from 'zod';
import { fetchParsed, MOCKS } from '../../lib/api';
import { JournalResponse, UncheckedResponse, loadJournal, loadKeys, loadPolicy, loadPresets, type MissionAction, type PresetsResponse } from '../../lib/mission';
import { useShell } from '../../store/shell';
import { navigate, useSearch } from '../../lib/router';
import { Link } from '../../lib/Link';
import { Tabs, TabPanel } from '../../components/ui';
import { IconPause, IconPlay, IconStop, IconCopy } from '../../components/icons';
import { AGENT_PAGE as P, MISSION_COPY as C, ROBINHOOD_MCP } from '../../copy/mission';
import { MiniBars, Spark } from '../../components/ui/charts';
import { LedMatrix } from '../../components/ui/Led';
import { countsOf, KillConfirm, type Metrics } from './Agents';
import { GuardBadge, StatusPill, agoText, guardLine, money, payloadOf, signed, useNow } from './parts';
import PolicyEditor from './PolicyEditor';
import Connection from './Connection';
import Performance from './Performance';
import { JournalTimeline } from './Journal';
import { LiveActivity } from './LiveActivity';
import './mission.css';
import './mission-screens.css';
import './connect.css';
import './agent-page.css';

const TABS = [L.activity, L.limits, L.performance, L.connection];
export const TAB_ALIASES: Record<string, string> = { journal: L.activity, activity: L.activity, policy: L.limits, limits: L.limits, performance: L.performance, keys: L.connection, connection: L.connection };
// TODO(spec): CA-18 has no performance history, positions, root block/proof,
// or client/venue/note fields. Reuse overview demo metadata only in mocks;
// live views omit unsupported values and never simulate proof verification.
interface DetailData { agent: Detail; policy: Policy; journals: JournalEntry[]; journalUnavailable?: boolean; cursor: string | null; keys: ApiKeyInfo[]; unchecked: z.infer<typeof UncheckedResponse>['rows']; presets: z.infer<typeof PresetsResponse>; metrics?: Metrics[string]; connection?: typeof demoConnections[keyof typeof demoConnections] }
export function AgentScreen({ data, flags, tab = L.activity, setTab, refresh, onData, loadMore, moreBusy = false }: { data: DetailData; flags: Partial<Flags>; tab?: string; setTab: (tab: string) => void; refresh: () => Promise<void>; onData: (data: DetailData) => void; loadMore: () => void; moreBusy?: boolean }) {
  const a = data.agent, m = data.metrics, now = useNow(), [action, setAction] = useState<MissionAction | null>(null), [rename, setRename] = useState(false), [name, setName] = useState(a.name), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  // The header's "Last active": the agent record's time or the live feed's newest call, whichever is later.
  const [liveLast, setLiveLast] = useState<string | null>(null);
  const lastSeen = [a.lastSeen, liveLast].filter((t): t is string => !!t).sort((x, y) => Date.parse(y) - Date.parse(x))[0];
  const linked = !!lastSeen && a.status === 'active' && now - Date.parse(lastSeen) < 60_000;
  const hourly = m?.hourly ?? hourlyChecks(data.journals, now);
  const blockedHourly = m ? demoBlocked(m.hourly, m.denied / Math.max(1, m.preflights24h)) : hourlyChecks(data.journals, now, true);
  const c = countsOf(a, { agents: [a], details: { [a.id]: a }, journals: { [a.id]: data.journals }, approvals: [], unchecked: data.unchecked }, m ? { [a.id]: m } : undefined);
  const saveName = async () => { if (busy || !name.trim()) return; setBusy(true); setError(''); try { await fetchParsed(`/agents/${encodeURIComponent(a.id)}`, AgentSchema, { method: 'PATCH', body: { name: name.trim() } }); await refresh(); setRename(false); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  // The wallet an agent trades from is the owner's choice: agents cannot set it themselves.
  const [walletForm, setWalletForm] = useState(false), [wallet, setWallet] = useState(a.wallet ?? '');
  const saveWallet = async (next: string | null) => {
    if (busy) return;
    if (next !== null && !/^0x[0-9a-fA-F]{40}$/.test(next.trim())) { setError(L.walletMustBeAddress); return; }
    setBusy(true); setError('');
    try { await fetchParsed(`/agents/${encodeURIComponent(a.id)}`, AgentSchema, { method: 'PATCH', body: { wallet: next === null ? null : next.trim() } }); await refresh(); setWalletForm(false); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <div className="page mc mission-screen mc-agent"><div className="mca-top"><nav className="mc-crumb" aria-label={L.breadcrumb}><Link to="/mission">{L.missionControl}</Link><span>/</span><span aria-current="page">{a.name}</span></nav><div className="mc-ahead-actions">{flags.mission_kill && a.status !== 'disconnected' && <><button className={`btn${a.status === 'soft_killed' ? ' btn-primary' : ''}`} onClick={() => setAction({ kind: a.status === 'soft_killed' ? 'resume' : 'pause', agent: a })}>{a.status === 'soft_killed' ? <IconPlay /> : <IconPause />}{a.status === 'soft_killed' ? L.resumeAgent : L.pauseAgent}</button><button className="btn mc-btn-kill" onClick={() => setAction({ kind: 'disconnect', agent: a })}><IconStop />{L.disconnect}</button></>}{a.status === 'disconnected' && <Link to="/mission/connect" className="btn btn-primary">{L.reconnect}</Link>}</div></div>
    <div className="page-head mc-ahead mca-head"><div className="mc-ahead-id mca-id">
      <div className="mca-title"><span className={'mca-emblem' + (linked ? ' is-live' : '')} aria-hidden="true"><LedMatrix pattern={linked ? 'ring' : 'pulse'} tone={a.status === 'active' ? 'blue' : 'ice'} size={46} speed={linked ? 1 : 0.35} /></span><h1>{a.name}</h1></div>
      {m && <p className="mca-intro">{m.note}</p>}
      <ul className="mca-meta"><li><StatusPill agent={a} /></li><li><GuardBadge agent={a} /></li>
        {m ? <><li>{m.client}</li><li>{m.venue}</li></> : <li>{a.kind === 'robinhood_mcp' && ROBINHOOD_MCP ? ROBINHOOD_MCP.label : a.kind === 'onchain' ? L.onChainAgent : a.kind === 'perp_venue' ? L.perpVenue : L.mcpAgent}</li>}
        <li className={linked ? 'is-live' : ''}>{lastSeen ? T.lastActive(agoText(Math.max(0, now - Date.parse(lastSeen)) / 1000)) : L.waitingForFirstCall}</li></ul>
    </div><HeadStats c={c} hourly={hourly} blocked={blockedHourly} m={m} unavailable={!!data.journalUnavailable} /></div>
    {a.status !== 'active' && <div className={`mc-banner ${a.status === 'soft_killed' ? 'strong' : 'danger'}`}><p>{a.status === 'soft_killed' ? T.paused(a.name) : T.disconnected(a.name, a.kind === 'robinhood_mcp')}</p></div>}
    {flags.unchecked_orders && a.status !== 'disconnected' && data.unchecked.length > 0 && <div className="mc-banner danger"><p><b>{L.anOrderWasPlacedWithoutACheck}</b> {data.unchecked.map((u) => T.order(u.side, money(u.notionalUsd ?? 0), u.instrument)).join(' · ')}. {C.unchecked}</p><button className="btn btn-sm" onClick={() => { void navigator.clipboard.writeText(L.beforeEveryOrderCallEkoPreflightAnd).then(() => setError(L.instructionsCopied)).catch(() => setError(L.couldNotCopyInstructions)); }}><IconCopy />{L.copyInstructions}</button></div>}
    {data.journalUnavailable && <p role="status">Activity journal is unavailable. Check counts are not reported.</p>}
    <div className="mc-tabs"><Tabs tabs={TABS} value={tab} onChange={setTab} label={L.agentDetails} id="agent" /></div>
    <TabPanel id="agent" index={0} active={tab === L.activity}>{tab === L.activity && <><LiveActivity agentId={a.id} now={now} onLastCall={setLiveLast} />
      <div className="mc-split mca-split"><section className="mca-decisions" aria-labelledby="mca-dec-h"><div className="sec-head"><h2 id="mca-dec-h">{P.decisions}</h2><span className="sub">{P.decisionsNote}</span></div><JournalTimeline entries={data.journals} agent={a} loadMore={loadMore} hasMore={!!data.cursor} busy={moreBusy} /></section>
      <aside className="mc-aside mca-aside">
        <section className="panel mca-guard"><div className="panel-head"><h3>{P.guard}</h3><GuardBadge agent={a} /></div><div className="panel-body">
          <dl className="mca-kv"><div><dt>{L.limits}</dt><dd>{riskModeLabel(data.policy.mode)}</dd></div><div><dt>{flags.approvals ? P.approvalLimit : L.denied + ' ' + L.above.trim()}</dt><dd className="num">{money(data.policy.approvalAboveUsd ?? 0)}</dd></div></dl>
          <p className="mc-p">{guardLine(a)}</p>
          <button className="btn btn-sm" onClick={() => setTab(L.limits)}>{flags.policy_editor ? P.editLimits : P.seeLimits}</button>
          {flags.unchecked_orders && <p className="note">{L.atEachCheckInTheAgentReports}</p>}</div></section>
        {m && m.rules.length > 0 && <section className="panel mca-rules"><div className="panel-head"><h3>{L.limitsHit24h}</h3></div><div className="panel-body"><ul>{m.rules.map(([rule, count]) => <li key={rule}><span>{ruleLabel(String(rule))}</span><b className="num">{count}</b><i className="mca-meter" aria-hidden="true"><i style={{ width: (Number(count) / Math.max(1, ...m.rules.map((r) => Number(r[1]))) * 100) + '%' }} /></i></li>)}</ul></div></section>}
        <section className="panel mca-log"><div className="panel-head"><h3>{L.aboutThisLog}</h3><span className="muted">{L.privateToYou}</span></div><div className="panel-body"><dl className="kv"><dt>{L.entriesToday}</dt><dd>{data.journals.filter((e) => now - Date.parse(e.ts) < 86400000).length}</dd><dt>{L.nextRoot}</dt><dd>{L.in}{300 - Math.floor(now / 1000) % 300}{L.s}</dd><dt>{L.storage}</dt><dd>{L.appendOnlyEncryptedPerUser}</dd></dl><p className="note">{L.entriesAreCommittedOnChainAsPrivate}</p></div></section>
      </aside></div></>}</TabPanel>
    <TabPanel id="agent" index={1} active={tab === L.limits}>{tab === L.limits && <PolicyEditor key={a.id} agent={a} policy={data.policy} presets={data.presets} flags={flags} onSaved={(policy) => onData({ ...data, policy })} />}</TabPanel>
    <TabPanel id="agent" index={2} active={tab === L.performance}>{tab === L.performance && <Performance metrics={m} />}</TabPanel>
    <TabPanel id="agent" index={3} active={tab === L.connection}>{tab === L.connection && <><Connection agent={a} keys={data.keys} flags={flags} metadata={data.connection} onKeys={(keys) => onData({ ...data, keys })} />
      {a.status !== 'disconnected' && <section className="panel" aria-label={L.agentWallet}><div className="panel-head"><h3>{L.agentWallet}</h3></div><div className="panel-body"><p className="mc-p num">{a.wallet ?? L.agentWalletUnset}</p><p className="note">{L.agentWalletHelp}</p>
        {walletForm ? <form className="mc-banner" onSubmit={(e) => { e.preventDefault(); void saveWallet(wallet); }}><label>{L.agentWallet}<input className="input" value={wallet} maxLength={42} spellCheck={false} placeholder="0x…" onChange={(e) => setWallet(e.target.value)} autoFocus /></label><button className="btn" disabled={busy || !wallet.trim()}>{L.saveWallet}</button><button type="button" className="btn btn-ghost" onClick={() => setWalletForm(false)}>{L.cancel}</button></form>
          : <><button className="btn btn-sm" onClick={() => { setWallet(a.wallet ?? ''); setWalletForm(true); }}>{L.setWallet}</button>{a.wallet && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void saveWallet(null)}>{L.clearWallet}</button>}</>}</div></section>}
      <button className="btn btn-sm btn-ghost" onClick={() => setRename(true)}>{L.renameAgent}</button></>}</TabPanel>
    {error && <p role="status">{error}</p>}
    {rename && <form className="mc-banner" onSubmit={(e) => { e.preventDefault(); void saveName(); }}><label>{L.name}<input className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} autoFocus /></label><button className="btn" disabled={busy || !name.trim()}>{L.saveName}</button><button type="button" className="btn btn-ghost" onClick={() => setRename(false)}>{L.cancel}</button></form>}
    {flags.mission_kill && action && <KillConfirm action={action} close={() => setAction(null)} refresh={refresh} />}
  </div>;
}
export default function AgentDetail({ params }: { params: Record<string, string> }) {
  return <AgentDetailLoader key={params.id} id={params.id} />;
}
function AgentDetailLoader({ id }: { id: string }) {
  const flags = useShell((s) => s.config?.flags) ?? ({} as Partial<Flags>), rt = useShell((s) => s.realtime), search = useSearch(), tab = TAB_ALIASES[search.get('tab') ?? ''] ?? L.activity;
  const [data, setData] = useState<DetailData | null>(null), [error, setError] = useState(''), [moreBusy, setMoreBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null), anchor = useRef<{ id: string; top: number } | null>(null);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const base = `/agents/${encodeURIComponent(id)}`;
    const [agent, policy, journals, keys, unchecked, presets, demo] = await Promise.all([fetchParsed(base, AgentDetailSchema, { signal }), loadPolicy(id, signal), loadJournal(id, undefined, undefined, signal), loadKeys(id, signal), flags.unchecked_orders ? fetchParsed(`${base}/unchecked-orders`, UncheckedResponse, { signal }) : Promise.resolve({ rows: [] }), loadPresets(signal), MOCKS ? import('../../mocks/demo/mission') : Promise.resolve(null)]);
    if (!signal?.aborted) { setData((old) => ({ agent, policy, journalUnavailable: journals.unavailable, journals: old ? [...journals.rows, ...old.journals.filter((e) => !journals.rows.some((n) => n.id === e.id))] : journals.rows, cursor: old ? old.cursor : journals.cursor ?? null, keys: keys.keys, unchecked: unchecked.rows, presets, metrics: demo?.demoMetrics[id], connection: demo?.demoConnections[id as keyof typeof demo.demoConnections] })); setError(''); }
  }, [id, flags.unchecked_orders]);
  useEffect(() => { const c = new AbortController(); void refresh(c.signal).catch((e: Error) => { if (e.name !== L.aborterror) setError(e.message); }); return () => c.abort(); }, [refresh]);
  useEffect(() => {
    if (!rt) return;
    return rt.subscribe('agents', (e) => {
      if (e.kind === 'journal' && e.data.agentId === id) {
        const row = [...(root.current?.querySelectorAll<HTMLElement>('[data-journal-id]') ?? [])].find((el) => el.getBoundingClientRect().top >= 0);
        anchor.current = row ? { id: row.dataset.journalId!, top: row.getBoundingClientRect().top } : null;
        setData((d) => d ? { ...d, journals: [e.data, ...d.journals.filter((j) => j.id !== e.data.id)] } : d);
      }
      if (e.kind === 'agent' && e.data.id === id) { setData((d) => d ? { ...d, agent: { ...d.agent, ...e.data } } : d); void refresh().catch((e: Error) => setError(e.message)); }
      if (e.kind === 'preflight' && e.data.agentId === id) { setData((d) => d ? { ...d, agent: { ...d.agent, lastSeen: new Date(e.ts).toISOString() } } : d); }
    }, async () => refresh());
  }, [rt, id, refresh]);
  useLayoutEffect(() => { const a = anchor.current; if (!a) return; const row = [...(root.current?.querySelectorAll<HTMLElement>('[data-journal-id]') ?? [])].find((el) => el.dataset.journalId === a.id); if (row) window.scrollBy(0, row.getBoundingClientRect().top - a.top); anchor.current = null; }, [data?.journals]);
  const more = async () => { if (!data?.cursor || moreBusy) return; setMoreBusy(true); try { const page = await loadJournal(id, data.cursor); setData((d) => d ? { ...d, journals: [...d.journals, ...page.rows.filter((e) => !d.journals.some((j) => j.id === e.id))], cursor: page.cursor ?? null } : d); } catch (e) { setError((e as Error).message); } finally { setMoreBusy(false); } };
  return <div ref={root}>{error && <div className="page mc"><p role="alert">{error}</p><button className="btn" onClick={() => void refresh().catch((e: Error) => setError(e.message))}>{L.retry}</button></div>}{data ? <AgentScreen data={data} flags={flags} tab={tab} setTab={(tab) => navigate(`/mission/agents/${encodeURIComponent(id)}?tab=${tab.toLowerCase()}`, true)} refresh={refresh} onData={setData} loadMore={() => void more()} moreBusy={moreBusy} /> : !error && <div className="page mc"><div className="skel" style={{ height: 240 }} role="status" aria-label={L.loadingAgent} /></div>}</div>;
}

/** Checks per hour over the last 24 hours, oldest first, from the journal (the demo carries its own series). */
export function hourlyChecks(journals: readonly JournalEntry[], now: number, deniedOnly = false): number[] {
  const out = Array.from({ length: 24 }, () => 0);
  for (const e of journals) {
    if (e.kind !== 'decision' || (deniedOnly && payloadOf(e).decision !== 'deny')) continue;
    const h = Math.floor((now - Date.parse(e.ts)) / 3_600_000);
    if (h >= 0 && h < 24) out[23 - h]++;
  }
  return out;
}
/** A limit's name in plain words ("Pool too thin"), never its policy key. */
export function ruleLabel(rule: string): string {
  return P.ruleLabels[rule] ?? POLICY_FIELDS.find((f) => f.key === rule)?.label ?? rule.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, (x) => x.toUpperCase());
}
/** The demo's blocked checks per hour: its hourly checks at its blocked share, with a steady unevenness. */
function demoBlocked(hourly: readonly number[], share: number): number[] {
  return hourly.map((v, i) => Math.max(0, v * share * (0.4 + ((i * 37) % 11) / 9)));
}
/** The head's figures, as on the Radar: a number, its graphic, its label. */
function HeadStats({ c, hourly, blocked, m, unavailable }: { c: { total: number; denied: number }; hourly: readonly number[]; blocked: readonly number[]; m?: Metrics[string]; unavailable: boolean }) {
  const share = c.total ? Math.round(c.denied / c.total * 100) : 0, cumul = m?.performance?.cumul;
  return <dl className="head-stats mca-stats">
    <div><dt>{P.checks24h}</dt><dd><span className="num">{unavailable ? '—' : c.total.toLocaleString()}</span><MiniBars series={hourly} height={22} label={P.hourlyLabel} /></dd></div>
    <div className="mca-stat-blocked"><dt>{P.blocked24h(share)}</dt><dd><span className="num">{unavailable ? '—' : c.denied.toLocaleString()}</span><MiniBars series={blocked} height={22} tone="warm" label={P.blockedHourlyLabel} /></dd></div>
    {m && <div><dt>{P.moneyAtWork}</dt><dd><span className="num">{money(m.exposureUsd)}<small className={'mca-pnl ' + (m.pnl24hUsd >= 0 ? 'up' : 'down')}>{signed(m.pnl24hUsd)}</small></span>{cumul?.length ? <span className="mca-stat-spark"><Spark series={cumul} height={22} label={P.pnlLabel} /></span> : null}</dd></div>}
  </dl>;
}
