import { useEffect, useState } from 'react';
import { z } from 'zod';
import { AddressSchema } from '@eko/shared';
import { DYOR } from '../../copy';
import { ApiError, fetchParsed } from '../../lib/api';
import './holder-quality.css';

/** Mirrors apps/edge/src/holder-quality.ts: GET /v2/coins/:address/holder-quality. */
export const HolderTrendPointSchema = z.object({
  ts: z.number(),
  holders: z.number().int().nonnegative(),
});

export const HolderQualitySchema = z.object({
  version: z.literal(2),
  coin: AddressSchema,
  asOfBlock: z.number(),
  history: z.object({ complete: z.boolean(), since: z.number() }),
  totalHolders: z.number().int().nonnegative(),
  realHolders: z.number().int().nonnegative(),
  dustHolders: z.number().int().nonnegative(),
  dustPct: z.number().min(0).max(100),
  transferOnlyHolders: z.number().int().nonnegative(),
  transferOnlyPct: z.number().min(0).max(100),
  thresholdMode: z.enum(['usd', 'supply_pct']),
  thresholdUsd: z.number().positive().nullable(),
  trend: z.array(HolderTrendPointSchema),
});

export type HolderQuality = z.infer<typeof HolderQualitySchema>;

export const holderQualityPath = (coin: string) => '/v2/coins/' + coin + '/holder-quality';

const fmtInt = (n: number) => Math.round(n).toLocaleString('en-US');
const fmtPct = (n: number) => `${Math.round(n * 10) / 10}%`;
const fmtThreshold = (r: HolderQuality) =>
  r.thresholdMode === 'usd' && r.thresholdUsd !== null
    ? `$${Number.isInteger(r.thresholdUsd) ? r.thresholdUsd : r.thresholdUsd.toFixed(2)}`
    : '0.01% of supply';

const isInflated = (r: HolderQuality) => r.totalHolders > 0 && (r.dustPct >= 50 || r.transferOnlyPct >= 40);

/** Plain-English 1-line headline summarizing real holders, dust share, and transfer-only wallets. */
export function holderSummary(r: HolderQuality): string {
  if (r.totalHolders === 0) return 'No active holders recorded yet.';
  const noun = r.totalHolders === 1 ? 'holder holds' : 'holders hold';
  const base = `${fmtInt(r.realHolders)} of ${fmtInt(r.totalHolders)} ${noun} at least ${fmtThreshold(r)} (${Math.round(r.dustPct)}% dust, ${Math.round(r.transferOnlyPct)}% never bought)`;
  return isInflated(r) ? `${base} — headline holder count looks inflated.` : `${base}.`;
}

export function HolderQualityPanel({ coin }: { coin: string }) {
  const [reply, setReply] = useState<HolderQuality | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    setReply(null);
    setError(null);
    fetchParsed(holderQualityPath(coin), HolderQualitySchema, { signal: ac.signal, background: true })
      .then(setReply)
      .catch((e: unknown) => {
        if (!ac.signal.aborted) {
          setError(
            e instanceof ApiError && e.status === 404 && e.message
              ? e.message
              : 'Holder quality is not available right now. Try again in a minute.',
          );
        }
      });
    return () => ac.abort();
  }, [coin]);

  if (error) return <p className="hq-note">{error}</p>;
  if (!reply) return <div className="skel hq-skel" aria-label="Loading holder quality" />;
  return <HolderQualityView reply={reply} />;
}

export function HolderQualityView({ reply: r }: { reply: HolderQuality }) {
  const inflated = isInflated(r);
  const realPct = r.totalHolders > 0 ? Math.round((r.realHolders / r.totalHolders) * 1000) / 10 : 0;
  const dustHigh = r.dustPct >= 50;
  const dustWarn = !dustHigh && r.dustPct >= 25;
  const transferHigh = r.transferOnlyPct >= 40;
  const transferWarn = !transferHigh && r.transferOnlyPct >= 20;
  const thresholdLabel = r.thresholdMode === 'usd' && r.thresholdUsd !== null
    ? `$${Number.isInteger(r.thresholdUsd) ? r.thresholdUsd : r.thresholdUsd.toFixed(2)}`
    : '0.01%';
  const since = new Date(r.history.since * 1000).toISOString().slice(0, 16).replace('T', ' ');

  return (
    <div className="hq">
      <p className={`hq-lead${inflated ? ' is-warn' : ''}`}>{holderSummary(r)}</p>

      <dl className="hq-stats" aria-label="Holder breakdown">
        <div className="hq-stat">
          <dt>Real holders (≥ {thresholdLabel})</dt>
          <dd>
            <span className={`hq-val num${!inflated && r.totalHolders > 0 ? ' up' : ''}`}>{fmtInt(r.realHolders)}</span>
            <span className="hq-sub num">{fmtPct(realPct)}</span>
          </dd>
        </div>
        <div className="hq-stat">
          <dt>Dust (&lt; {thresholdLabel})</dt>
          <dd>
            <span className={`hq-val num${dustHigh ? ' danger' : dustWarn ? ' warn' : ''}`}>{fmtInt(r.dustHolders)}</span>
            <span className="hq-sub num">{fmtPct(r.dustPct)}</span>
          </dd>
        </div>
        <div className="hq-stat">
          <dt>Never bought (airdrop/transfer)</dt>
          <dd>
            <span className={`hq-val num${transferHigh ? ' danger' : transferWarn ? ' warn' : ''}`}>{fmtInt(r.transferOnlyHolders)}</span>
            <span className="hq-sub num">{fmtPct(r.transferOnlyPct)}</span>
          </dd>
        </div>
      </dl>

      {r.totalHolders > 0 && (
        <div className="hq-split">
          <div
            className="hq-bar"
            role="img"
            aria-label={`Holder split: ${fmtPct(realPct)} real holders and ${fmtPct(r.dustPct)} dust`}
          >
            <span className="hq-bar-real" style={{ width: `${realPct}%` }} />
            <span className={`hq-bar-dust${dustHigh ? ' is-high' : ''}`} style={{ width: `${Math.max(0, 100 - realPct)}%` }} />
          </div>
          <div className="hq-legend">
            <span className="hq-legend-item">
              <span className="hq-dot hq-dot-real" aria-hidden="true" />
              <span>Real {fmtPct(realPct)}</span>
            </span>
            <span className="hq-legend-item">
              <span className={`hq-dot hq-dot-dust${dustHigh ? ' is-high' : ''}`} aria-hidden="true" />
              <span>Dust {fmtPct(r.dustPct)}</span>
            </span>
          </div>
        </div>
      )}

      {r.trend.length >= 2 && <HolderSparkline trend={r.trend} />}

      <p className="hq-note">
        Counts active wallets with a positive balance, excluding the pool, launcher, routers, and burn addresses.
        {r.thresholdMode === 'supply_pct' && ' Price is unavailable, so the real-holder cutoff falls back to 0.01% of total supply.'}
        {!r.history.complete && ` Counted since EKO started following this coin (${since} UTC): earlier transfers are not included.`}
        {' '}{DYOR}
      </p>
    </div>
  );
}

function HolderSparkline({ trend }: { trend: HolderQuality['trend'] }) {
  const width = 240;
  const height = 44;
  const padX = 4;
  const padTop = 6;
  const padBottom = 6;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBottom;

  const first = trend[0]!;
  const last = trend[trend.length - 1]!;
  const delta = last.holders - first.holders;
  const down = delta < 0;

  let min = first.holders;
  let max = first.holders;
  for (const p of trend) {
    if (p.holders < min) min = p.holders;
    if (p.holders > max) max = p.holders;
  }
  const span = max - min;

  const coords = trend.map((p, i) => {
    const x = padX + (plotW * i) / (trend.length - 1);
    const y = span === 0 ? padTop + plotH / 2 : padTop + plotH - ((p.holders - min) / span) * plotH;
    return [Number(x.toFixed(2)), Number(y.toFixed(2))] as const;
  });

  const linePoints = coords.map(([x, y]) => `${x},${y}`).join(' ');
  const lastCoord = coords[coords.length - 1]!;
  const firstCoord = coords[0]!;
  const baseY = height - padBottom;
  const areaPath = `M ${firstCoord[0]} ${baseY} L ${coords.map(([x, y]) => `${x} ${y}`).join(' L ')} L ${lastCoord[0]} ${baseY} Z`;
  const deltaLabel = delta > 0 ? `+${fmtInt(delta)}` : delta < 0 ? `-${fmtInt(Math.abs(delta))}` : '0';

  return (
    <div className="hq-trend">
      <div className="hq-trend-head">
        <span className="hq-trend-label">Holder count trend</span>
        <span className="hq-trend-range">
          {fmtInt(first.holders)} → {fmtInt(last.holders)}
          <span className={`hq-trend-delta${delta > 0 ? ' up' : down ? ' down' : ''}`}>({deltaLabel})</span>
        </span>
      </div>
      <svg
        className="hq-spark"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Holder count trend from ${fmtInt(first.holders)} to ${fmtInt(last.holders)} holders`}
      >
        <line className="hq-spark-base" x1={padX} y1={baseY} x2={width - padX} y2={baseY} vectorEffect="non-scaling-stroke" />
        <path className={`hq-spark-area${down ? ' down' : ''}`} d={areaPath} />
        <polyline className={`hq-spark-line${down ? ' down' : ''}`} points={linePoints} vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

export default HolderQualityPanel;
