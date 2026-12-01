import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CoinCardSchema, type CoinCard } from '@eko/shared';
import { GuardCompact, RatingPriceFact } from '../../components/GuardCompact';
import { AnalysisPolicyNotice } from '../../components/PolicyLinks';
import { PaneResizer } from '../../components/shell/PaneResizer';
import { TradePanel } from '../../components/trade/TradePanel';
import { antiSnipeDeadline } from '../../components/trade/tradePanelModel';
import { HeatTag, UntrustedText, VerdictChip } from '../../components/ui';
import { MiniBars, Spark } from '../../components/ui/charts';
import { WatchButton } from '../../components/WatchButton';
import { NOT_CHECKED, NOT_FULLY_CHECKED, SELL_CHECK_NOT_AVAILABLE, SELL_CHECK_TEXT } from '../../copy/availability';
import { launchpadLabel, quotedIn } from '../../copy/chain';
import { featureLink } from '../../features';
import { fetchParsed, isRateLimited } from '../../lib/api';
import { serverNow } from '../../lib/clock';
import { coinExplorer } from '../../lib/coinLinks';
import { expandTo } from '../../lib/expand';
import type { formatAge } from '../../lib/format';
import { displayHeat, marking, markClass, type HeatRow } from '../../lib/heat';
import { Link } from '../../lib/Link';
import { useRealtime } from '../../lib/RealtimeContext';
import { exitMeasured, sellCheckNotAvailable, sellCheckOf } from '../../lib/sellCheck';
import { useMedia } from '../../lib/useMedia';
import { useShell } from '../../store/shell';
import { SCORE_TITLE, SCORE_VERDICT, ScoreParts, scoreWhy } from './CoinScore';
import { FlowBar, flowFigure } from './FlowBar';
import { Decode } from './radarMotion';
import { age, exitText, noMatchLabel, pct, playbookName, price, sentences, usd } from './radarModel';
import { useGuardCoin } from './useGuardCoin';

export { FlowBar };
export { HeatLegend, HotStrip, RadarRowView } from './RadarListParts';

function Section({ title, figure, children }: { title: string; figure?: ReactNode; children: ReactNode }) { return <section className="insp-sec"><h3>{title}{figure}</h3>{children}</section>; }
export function InspectorGuard({ card, href, mark = '' }: { card: CoinCard; href: string; mark?: string }) {
  const top = card.playbooks.find(p => p.level === 'danger') ?? card.playbooks.find(p => p.level === 'monitor');
  return <div className={`insp-box insp-guard${card.verdict.level === 'danger' ? ' danger' : ''} ${mark}`}><div className="insp-guard-top"><b>{card.verdict.level === 'pending' ? NOT_FULLY_CHECKED : top ? `Watch for: ${playbookName(top.id, top.level)}` : 'No scam playbooks matched'}</b><Link to={href} className="insp-link">Evidence</Link></div><p>{sentences(card.verdict.reasons)}{top?.history && ` Deployer: ${top.history.deployerRuns} prior flagged runs.`}</p><AnalysisPolicyNotice /></div>;
}
export function CoinInspector({ row, close, onCard, formatRowAge = age, stale = false, tradeVisible = true }: { row: HeatRow; close: () => void; onCard: (card: CoinCard) => void; formatRowAge?: typeof formatAge; stale?: boolean; tradeVisible?: boolean }) {
  const guard = useGuardCoin(row.address),rt=useRealtime();
  const wide = useMedia('(min-width:1480px)'), panel = useRef<HTMLElement>(null);
  const [card, setCard] = useState<CoinCard | null>(null), [error, setError] = useState(false), [retry, setRetry] = useState(0);
  const antiSnipeEndsAt = useMemo(() => antiSnipeDeadline(card, guard.card, serverNow()), [card, guard.card]);
  useEffect(() => { const ac = new AbortController(); setError(false); void fetchParsed(`/coins/${row.address}`, CoinCardSchema, { signal: ac.signal }).then((data) => { if (!ac.signal.aborted) { setCard(data); onCard(data); } }).catch((e) => { if (e.name !== 'AbortError' && !isRateLimited(e)) setError(true); }); return () => ac.abort(); }, [row.address, retry]);
  useEffect(()=>rt?.subscribe<'coin'>(`coin:${row.address}`,event=>{if(event.kind==='card'){setCard(event.data);onCard(event.data);}},()=>setRetry(n=>n+1)),[rt,row.address]);
  useEffect(() => { if (!wide) panel.current?.focus(); }, [wide]);
  const score = card?.ekoScore ?? row.ekoScore, flow = card?.flow;
  const assessment = guard.assessment ?? row.guardV2 ?? undefined;
  const verdict = card?.verdict.level ?? row.verdict;
  const pending = !!row.verdictPending && !card;
  const redFlag = card?.tradeability.honeypot || card?.playbooks.some((m) => m.level === 'danger' && m.confidence >= .97);
  const mk = marking({ ...row, verdict: card?.verdict.level ?? row.verdict }, { redFlag });
  const fullTo = `/coin/${row.address}`;
  const explorer = coinExplorer(row.address);
  // The deployer's line shows only while a feature gives it a page (features.ts): nothing changes otherwise.
  const deployer = card && card.identity.deployer.toLowerCase() !== card.identity.address.toLowerCase() ? card.identity.deployer : null;
  const deployerTo = useShell(s => deployer ? featureLink('deployer', deployer, s.config?.flags) : null);
  // The drag edge sits just outside the pane (the pane scrolls); as an overlay dialog it is the first stop of the focus loop.
  return <><button className="insp-scrim" tabIndex={-1} aria-label="Close details" onClick={close} /><PaneResizer storageKey="coin" controls="radar-inspector" label="Resize coin details" /><aside ref={panel} className="insp radar-insp" id="radar-inspector" tabIndex={-1} role={wide ? undefined : 'dialog'} aria-modal={wide ? undefined : true} aria-label={`$${row.symbol.text} details`} onKeyDown={(e) => {
    if (!wide && e.key === 'Tab') { const edge = document.querySelector<HTMLElement>('.pane-resize[aria-controls="radar-inspector"]'); const nodes = [...(edge ? [edge] : []), ...(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled)') ?? [])]; if (!nodes.length) return; const first = nodes[0], last = nodes[nodes.length - 1]; if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); } }
  }}><div className="insp-bar"><span>Coin</span><a className="iconbtn insp-expand" href={fullTo} title="Open the full page" onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); void expandTo(fullTo, panel.current!); }}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7 9" /></svg><span>Expand</span></a><button className="iconbtn" onClick={close} aria-label="Close details">×</button></div>
    <div className="insp-id"><h2><Decode text={`$${row.symbol.text}`}><span>$<UntrustedText value={card?.identity.symbol ?? row.symbol} /></span></Decode></h2><span className="tags"><HeatTag heat={displayHeat({ ...row, verdict: card?.verdict.level ?? row.verdict })} /><RatingPriceFact move={row.priceMove}/><VerdictChip guard={assessment} level={verdict} verdictPending={pending} stateLabel={noMatchLabel({ ...row, verdict, verdictPending: pending, guardV2: assessment })} evaluatedPlaybooks={card?.verdict.evaluatedPlaybooks ?? row.evaluatedPlaybooks} meta={card?.meta} missing={row.missingChecks} historyPartial={card ? card.verdict.historyPartial : row.historyPartial} /></span></div><p className="insp-sub"><span><UntrustedText value={card?.identity.name ?? row.name} /> · {launchpadLabel(row.launchpad, row.stage === 'graduated')}{row.quoteSymbol ? ` ${quotedIn(row.quoteSymbol)}` : ''} · {formatRowAge(row.ageSec)} old</span><span className="addr" title={row.address}>{row.address.slice(0, 6)}…{row.address.slice(-4)} <button className="iconbtn" aria-label="Copy address" onClick={() => void navigator.clipboard?.writeText(row.address)}>⧉</button>{explorer && <a className="insp-explorer" href={explorer.href} target="_blank" rel="noopener noreferrer" title="Open the contract on the explorer">Explorer ↗</a>}</span></p>
    {/* TODO(spec): CoinCard lacks price/chart fields. Use the selected RadarRow for price/chart and optional market cap. */}
    <div className="insp-price"><b className="num">{row.priceUnavailable ? NOT_CHECKED : price(row.priceUsd)}</b><span className={`num${row.change1hPct > 0 ? ' up' : ''}`}>{row.unavailable?.includes('change') ? NOT_CHECKED : pct(row.change1hPct)} 1h</span>{row.change24hPct !== undefined && <span className={`num${row.change24hPct > 0 ? ' up' : ''}`}>{row.unavailable?.includes('change') ? NOT_CHECKED : pct(row.change24hPct)} 24h</span>}</div>
    {row.spark8h && <div className="insp-chart"><Spark series={row.spark8h} height={120} label={`Price over the last ${age(Math.min(28800, Math.max(60, row.ageSec)))}`} /><MiniBars series={row.spark8h.slice(1).map((v, i) => Math.abs(v - row.spark8h![i]) + 1.5)} height={26} label="Price movement over the same time" /><div className="insp-axis"><span>{age(Math.min(28800, Math.max(60, row.ageSec)))} ago</span><span>{age(Math.min(28800, Math.max(60, row.ageSec)) / 2)}</span><span>Now</span></div></div>}
    {guard.assessment && <GuardCompact verdict={{version:2,assessment:guard.assessment}} />}
    {error ? <div role="status">Could not load coin details. <button className="btn" onClick={() => setRetry((n) => n + 1)}>Retry</button></div> : !card ? <div className="skel" aria-label="Loading coin details" style={{ height: 100 }} /> : <>
      <InspectorGuard card={card} href={fullTo} mark={mk?.kind === 'ember' ? markClass(mk) : ''} />
      {deployer && deployerTo && <Section title="Dev"><p className="insp-dev"><Link to={deployerTo} className="addr" title={deployer}>{deployer.slice(0, 6)}…{deployer.slice(-4)}</Link> · <Link to={deployerTo} className="insp-link">Launch history</Link></p></Section>}
      <Section title="Can you get out?"><dl className="insp-kv">{[['Exit cost at $100', exitMeasured(card, 'usd100') ? exitText(card.tradeability.exitCostPct.usd100) : sellCheckNotAvailable(card) ? SELL_CHECK_NOT_AVAILABLE : NOT_CHECKED], ['Exit cost at $1K', exitMeasured(card, 'usd1k') ? exitText(card.tradeability.exitCostPct.usd1k) : sellCheckNotAvailable(card) ? SELL_CHECK_NOT_AVAILABLE : NOT_CHECKED], ...(sellCheckOf(card) ? [['Sell check', SELL_CHECK_TEXT[sellCheckOf(card)!]]] : sellCheckNotAvailable(card) ? [['Sell check', SELL_CHECK_NOT_AVAILABLE]] : []), ['Liquidity', row.unavailable?.includes('liquidity') ? NOT_CHECKED : usd(row.liquidityUsd)], ...(row.marketCapUsd === undefined ? [] : [['FDV', usd(row.marketCapUsd)]])].map(([label, value]) => <div key={label}><dt>{label}</dt><dd className={(label === 'Exit cost at $100' && exitMeasured(card, 'usd100') && card.tradeability.exitCostPct.usd100 > 15) || (label === 'Exit cost at $1K' && exitMeasured(card, 'usd1k') && card.tradeability.exitCostPct.usd1k > 15) || (label === 'Sell check' && sellCheckOf(card) === 'refused') ? 'num bad' : 'num'}>{value}</dd></div>)}</dl></Section>
      {score && <Section title="EKO score" figure={<b className={`num insp-score score-${score.band}`} title={SCORE_TITLE}>{score.value} <span className="score-word">{SCORE_VERDICT[score.band]}</span></b>}><ScoreParts score={score} cells={16} /><p className="insp-score-why">{scoreWhy(score)}</p></Section>}
      {row.unavailable?.includes('flow') && !flow?.activity ? <Section title="Who’s buying">{NOT_CHECKED}</Section> : flow && <Section title="Who’s buying" figure={<b className="num">{flowFigure(flow, row.unavailable?.includes('flow'))}</b>}><FlowBar flow={flow} unavailable={row.unavailable?.includes('flow')} legend /></Section>}
    </>}
    <Section title="Watch"><WatchButton kind="coin" target={row.address} /></Section>
    <Section title="Trade"><div className="insp-box"><TradePanel coin={row.address} priceUsd={row.priceUsd} priceUnavailable={row.priceUnavailable} guard={guard.assessment ?? row.guardV2} stale={stale} visible={tradeVisible} antiSnipeEndsAt={antiSnipeEndsAt} /></div></Section>
  </aside></>;
}
