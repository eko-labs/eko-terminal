import { memo, Suspense, useEffect, useRef } from 'react';
import { EKO_SCORE_BAND_LABEL, type RadarRow } from '@eko/shared';
import { BlueChipBadge } from '../../components/BlueChip';
import { CoinAvatar } from '../../components/CoinAvatar';
import { CompactVerdictChip } from '../../components/GuardCompact';
import { HeatTag, Info, Seg, UnavailableValue, UntrustedText } from '../../components/ui';
import { Spark } from '../../components/ui/charts';
import { DANGER_ACCEPTED_TITLE, REFUSED_TITLE, RUN_UP_LEGEND, SELL_FAILS, SELL_FAILS_TITLE, TRADING_PAUSED_TITLE } from '../../copy/availability';
import { launchpadLabel, quotedIn } from '../../copy/chain';
import type { PlaceSlots } from '../../features';
import { formatCoinPrice } from '../../lib/format';
import { activityRatio, displayHeat, heatOf, marking, markClass } from '../../lib/heat';
import { runUpScore } from '../../lib/runUp';
import { useShell } from '../../store/shell';
import { useUi } from '../../store/ui';
import { SCORE_TITLE, ScoreCell, ScoreMini, scoreWhy } from './CoinScore';
import { FlowBar, FLOW_SHARE_TITLE, buyShare } from './FlowBar';
import { Decode, Roll } from './radarMotion';
import { age, exitText, hotMetrics, isLifeless, marketCapOf, noMatchLabel, pct, playbookName, refused, rowWhy, usd, type HotWindow } from './radarModel';

export function HeatLegend() {
  return <div className="heat-legend" aria-label="How rows are marked">{['Hot', 'Normal', 'Fading', 'Danger'].map((word, i) => <span key={word}><i className={`sw ${['hot', 'normal', 'fading', 'avoid'][i]}`} />{word}</span>)}<Info label="How rows are marked">A blue-white shimmer grows from warming (3%+ in an hour, agents 25%+, momentum 60+) to Hot (momentum 70+, rising, agents 30%+) to surging (10%+, agents 40%+). A dark ember marks falling activity (down 8%+, momentum under 65), Danger, and red flags (honeypot, 75%+ exit cost, or a Danger match at 97%+ confidence). Danger always wins. Momentum is the EKO score's momentum part; without it, only price and flow predicates apply. The marks describe activity; they are not a reason to buy. {RUN_UP_LEGEND}</Info></div>;
}
const shortCa = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** A coin's ticker; a coin with no name yet (seconds after launch) shows its short address, never a lone "$". */
function CoinTicker({ c }: { c: { symbol: RadarRow['symbol']; address: string } }) {
  if (!c.symbol.text.trim()) return <span className="noname" title={c.address}>{shortCa(c.address)}</span>;
  return <Decode text={`$${c.symbol.text}`}><span>$<UntrustedText value={c.symbol} /></span></Decode>;
}
/** Features' figures in each row (placeSlots.tsx coinRow), as columns after the verdict. */
type CoinRowPlace = NonNullable<PlaceSlots['coinRow']>;
const NO_COLS: readonly CoinRowPlace[] = [];
export const RadarRowView = memo(function RadarRowView({ c, cols = NO_COLS, selected, select, trade, pulse, confidence, stateLabel = noMatchLabel(c), scanDelayed = false }: { c: RadarRow; cols?: readonly CoinRowPlace[]; selected: boolean; select: (c: RadarRow, el: HTMLElement) => void; trade: (c: RadarRow, el: HTMLElement) => void; pulse: number; confidence?: number; stateLabel?: string; scanDelayed?: boolean }) {
  const tradingLive = useShell((st) => st.config?.trading.liveEnabled !== false);
  const el = useRef<HTMLTableRowElement>(null);
  useEffect(() => { const row = el.current; if (!pulse || !row) return; row.classList.remove('pulse'); void row.offsetWidth; row.classList.add('pulse'); }, [pulse]);
  const score = c.verdictPending || c.verdict === 'pending' ? undefined : runUpScore(c);
  const riskMode = useUi((st) => st.riskMode), no = refused(c, riskMode);
  const heat = displayHeat(c);
  const why = rowWhy(c);
  return <tr ref={el} data-address={c.address} className={`h-${heatOf(c)} ${markClass(marking(c))}${selected ? ' sel' : ''}`} onClick={(e) => select(c, e.currentTarget.querySelector<HTMLButtonElement>('[data-pick]')!)}>
    <td className="c-coin"><button data-pick className="rt-pick" aria-pressed={selected} aria-controls={selected ? 'radar-inspector' : undefined} onClick={(e) => { e.stopPropagation(); select(c, e.currentTarget); }}><CoinAvatar symbol={c.symbol.text} imageUrl={c.imageUrl} size={36} /><span className="rt-meta"><span className="rt-top"><span className="rt-sym" title={`$${c.symbol.text}`}><CoinTicker c={c} /></span><BlueChipBadge value={c.blueChip} />{(c.smartBuyers ?? 0) > 0 && <span className="sb-chip num" title={`${c.smartBuyers} repeat early ${c.smartBuyers === 1 ? 'buyer' : 'buyers'} (2+ graduated coins)`}>★ {c.smartBuyers}</span>}{c.ekoScore && <ScoreMini score={c.ekoScore} />}</span><span className="rt-name">{(heat === 'hot' || heat === 'fading') && <><i className={`rt-activity ${heat}`} aria-hidden="true" /><span className="sr">{heat === 'hot' ? 'Hot' : 'Fading'} </span></>}<UntrustedText value={c.name} /> · <span className="rt-ca num" title={c.address}>{shortCa(c.address)}</span> · <span className="rt-pad">{launchpadLabel(c.launchpad, c.stage === 'graduated')}{c.quoteSymbol ? ` ${quotedIn(c.quoteSymbol)}` : ''}</span> · {age(c.ageSec)}</span></span></button></td>
    <td className="c-guard"><CompactVerdictChip priceMove={c.priceMove} level={c.verdict} guard={c.guardV2} failed={c.guardRefreshFailed} pending={c.verdictPending} scanDelayed={scanDelayed} evaluatedPlaybooks={c.evaluatedPlaybooks} missing={c.missingChecks} stateLabel={stateLabel} runUp={score} historyPartial={c.historyPartial} />{why && <span className={`rt-why${c.verdict === 'danger' ? ' bad' : ''}`} title={why}>{why}</span>}</td>
    {cols.map(col => { const Cell = col.cell; return <td key={col.id} className="c-place r num"><Suspense fallback={null}><Cell row={c} /></Suspense></td>; })}
    <td className="c-watch">{c.topPlaybook ? <><span className="rt-play">{playbookName(c.topPlaybook, c.verdict)}</span>{confidence !== undefined && <span className="rt-conf">{Math.round(confidence * 100)}% confidence</span>}</> : why ? <span className={`rt-play${c.verdict === 'danger' ? ' bad' : ''}`}>{why}</span> : null}</td>
    <td className="c-sig r">{c.ekoScore && <ScoreCell score={c.ekoScore} />}</td>
    <td className="c-beta r">{c.beta && <span className="rt-sig"><span className="tag">Beta</span>{c.beta.apeScore !== undefined && <b className="num">{c.beta.apeScore}</b>}{c.beta.setupGrade && <span>{c.beta.setupGrade}</span>}</span>}</td>
    <td className="c-price r num">{c.priceUnavailable ? <UnavailableValue /> : <Roll value={formatCoinPrice(c.priceUsd)} />}</td>
    <td className="c-mcap r num">{c.unavailable?.includes('marketCap') || c.marketCapUsd === undefined ? <UnavailableValue /> : <Roll value={usd(c.marketCapUsd)} />}</td>
    <td className={`c-1h r num${c.change1hPct > 0 && c.verdict !== 'danger' ? ' up' : ''}`}>{c.unavailable?.includes('change') ? <UnavailableValue /> : <Roll value={pct(c.change1hPct)} />}</td>
    <td className="c-spark">{c.unavailable?.includes('spark') ? <UnavailableValue /> : c.spark8h && <div className="rt-spark"><Spark series={c.spark8h} height={28} /></div>}</td>
    <td className="c-flow">{c.unavailable?.includes('flow') && !c.flow.activity ? <UnavailableValue /> : <div className="rt-flow" title={c.flow.activity ? FLOW_SHARE_TITLE : undefined}><FlowBar flow={c.flow} unavailable={c.unavailable?.includes('flow')} compact /><span className="num">{c.flow.activity ? (s => s === null ? '—' : `${s}%`)(buyShare(c.flow.activity)) : `${Math.round(c.flow.agentPct)}%`}</span></div>}</td>
    <td className="c-liq r num">{c.unavailable?.includes('liquidity') ? <UnavailableValue /> : usd(c.liquidityUsd)}</td><td className={`c-exit r num${c.sellCheck?.status === 'refused' || (!c.unavailable?.includes('exitCost') && c.exitCost1kPct > 15) ? ' bad' : ''}`} title={c.sellCheck?.status === 'refused' ? SELL_FAILS_TITLE : undefined}>{c.sellCheck?.status === 'refused' ? SELL_FAILS : c.unavailable?.includes('exitCost') ? <UnavailableValue /> : exitText(c.exitCost1kPct)}</td>
    <td className="c-act r"><button className={`btn btn-sm${no || !tradingLive || c.verdict === 'danger' || isLifeless(stateLabel) ? '' : ' btn-primary'}`} disabled={c.verdictPending || no || !tradingLive} title={no ? REFUSED_TITLE(riskMode, c.hardDanger === true) : c.verdict === 'danger' ? DANGER_ACCEPTED_TITLE : !tradingLive ? TRADING_PAUSED_TITLE : undefined} aria-label={no ? 'Refused by the guard' : !tradingLive ? `Trade $${c.symbol.text}: ${TRADING_PAUSED_TITLE}` : `Trade $${c.symbol.text}`} onClick={(e) => { e.stopPropagation(); trade(c, e.currentTarget); }}>{no ? 'Refused' : 'Trade'}</button></td>
  </tr>;
});
// A tile has room for one decimal on small moves only: +2066.7% reads as +2,067%.
const tilePct = (v: number) => Math.abs(v) >= 100 ? `${v > 0 ? '+' : ''}${Math.round(v).toLocaleString('en-US')}%` : pct(v);
const HOT_WINDOWS = ['1h', '24h'] as const;
export function HotStrip({ coins, window, onWindowChange, selected, select, loading = false }: {
  coins: RadarRow[]; window: HotWindow; onWindowChange: (window: HotWindow) => void;
  selected: string | null; select: (c: RadarRow, el: HTMLElement) => void; loading?: boolean;
}) {
  const day = window === '24h';
  return <section className="hot-strip" aria-labelledby="hot-h" aria-busy={loading}>
    <div className="sec-head">
      <h2 id="hot-h">Hot right now</h2>
      <Seg options={HOT_WINDOWS} value={window} onChange={(value) => onWindowChange(value === '24h' ? '24h' : '1h')} label="Hot trading window" />
      <span className="sub hot-description">
        <span aria-hidden={day}>Unusual trading in the last hour against each coin's usual hour, then the most active. Not a recommendation.</span>
        <span aria-hidden={!day}>Trading in the last 24 hours ranked by volume and price change. Not a recommendation.</span>
      </span>
    </div>
    <div className="hot-grid">{coins.length ? coins.map((c) => {
      const { volume, change } = hotMetrics(c, window);
      const cap = marketCapOf(c);
      const ratio = activityRatio(c);
      return <button type="button" key={c.address} className={`htile ${markClass(marking(c))}${selected === c.address ? ' sel' : ''}`} aria-pressed={selected === c.address} onClick={(e) => select(c, e.currentTarget)}>
        <span className="htile-top"><CoinAvatar symbol={c.symbol.text} imageUrl={c.imageUrl} size={34} /><span className="htile-sym" title={`$${c.symbol.text} · ${c.address}`}><CoinTicker c={c} />{c.symbol.text.trim() && <span className="rt-ca num">{shortCa(c.address)}</span>}</span><span className="htile-tags"><BlueChipBadge value={c.blueChip} /><CompactVerdictChip priceMove={c.priceMove} linked={false} level={c.verdict} stateLabel={noMatchLabel(c)} guard={c.guardV2} failed={c.guardRefreshFailed} pending={c.verdictPending} evaluatedPlaybooks={c.evaluatedPlaybooks} missing={c.missingChecks} historyPartial={c.historyPartial} /></span></span>
        <span className="htile-mid">
          <span className="htile-spark">{c.spark8h && <Spark series={c.spark8h} height={42} />}</span>
          <span className="htile-move"><b className="num up">{change === undefined ? <UnavailableValue /> : <Roll value={tilePct(change)} />}</b><small>{window}</small></span>
        </span>
        <span className="htile-foot">
          {c.ekoScore && <span className={`htile-score score-${c.ekoScore.band}`} title={`${SCORE_TITLE} ${scoreWhy(c.ekoScore)}`}>Score<b className="num">{c.ekoScore.value}</b><small className="score-word">{EKO_SCORE_BAND_LABEL[c.ekoScore.band]}</small></span>}
          <span>Vol {window}<b className="num">{volume === undefined ? <UnavailableValue /> : usd(volume)}</b>
            {!day && <small className="htile-usual">{c.volumeBaselineUsd === undefined ? 'new coin' : `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}× usual`}</small>}
          </span>
          <span className="htile-mc"><span className="lbl-long">Market cap</span><span className="lbl-short" aria-hidden="true">MC</span><b className="num">{cap === undefined ? <UnavailableValue /> : usd(cap)}</b></span>
        </span>
      </button>;
    }) : loading
      ? [0, 1, 2].map((i) => <div key={i} className="htile htile-skel skel" aria-hidden="true" />)
      : <p className="htile htile-empty muted">Nothing unusual in the last {day ? '24 hours' : 'hour'}.</p>}
    </div>
  </section>;
}
