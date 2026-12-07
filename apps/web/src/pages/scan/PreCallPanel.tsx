import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { AddressSchema } from '@eko/shared';
import { ApiError, fetchParsed } from '../../lib/api';
import { explorerAddress } from '../../lib/coinLinks';
import { formatCompactUsd } from '../../lib/format';
import './precall.css';

/** Mirrors apps/edge/src/precall.ts: GET /v2/coins/:coin/precall?at=...&windowMin=... */
export const PRECALL_ROLES = ['dev', 'sniper', 'bundle'] as const;
export type PreCallRole = (typeof PRECALL_ROLES)[number];

const PreCallAmountSchema = z.object({
  native: z.number(),
  usd: z.number().nullable(),
});

export const PreCallWalletSchema = z.object({
  wallet: AddressSchema,
  roles: z.array(z.enum(PRECALL_ROLES)),
  preBought: PreCallAmountSchema,
  postSold: PreCallAmountSchema,
  preBuys: z.number().int().nonnegative(),
  postSells: z.number().int().nonnegative(),
  firstBuySecBefore: z.number().nonnegative(),
  firstSellSecAfter: z.number().nonnegative().nullable(),
  soldPct: z.number().min(0).max(100),
  dumpedAfter: z.boolean(),
});
export type PreCallWallet = z.infer<typeof PreCallWalletSchema>;

export const PreCallReportSchema = z.object({
  version: z.literal(2),
  coin: AddressSchema,
  asOfBlock: z.number(),
  native: z.string().max(12),
  callTs: z.number(),
  windowMin: z.number().positive(),
  afterWindowMin: z.number().nonnegative(),
  history: z.object({ complete: z.boolean(), since: z.number() }),
  unpriced: z.enum(['quote_not_converted', 'no_price']).optional(),
  preBuyers: z.number().int().nonnegative(),
  sellersAfter: z.number().int().nonnegative(),
  dumpedCount: z.number().int().nonnegative(),
  preBought: PreCallAmountSchema,
  soldAfter: PreCallAmountSchema,
  dumpedSharePct: z.number().min(0).max(100),
  wallets: z.array(PreCallWalletSchema),
});
export type PreCallReport = z.infer<typeof PreCallReportSchema>;

export const PRECALL_PRESETS = [
  { label: '15m ago', min: 15 },
  { label: '30m ago', min: 30 },
  { label: '1h ago', min: 60 },
  { label: '2h ago', min: 120 },
  { label: '6h ago', min: 360 },
] as const;

export const PRECALL_WINDOWS = [10, 15, 30, 60] as const;
export type PreCallWindowMin = (typeof PRECALL_WINDOWS)[number];

export const PRECALL_DISCLAIMER =
  'On-chain buy and sell timing around this timestamp. Timing alone does not establish identity or coordination.';

const ROLE_WORD: Record<PreCallRole, string> = {
  dev: 'Deployer',
  bundle: 'Bundle',
  sniper: 'Sniper',
};

const ROLE_TITLE: Record<PreCallRole, string> = {
  dev: 'Deployed this coin',
  bundle: 'Bought in one transaction with other wallets, or passed tokens between them',
  sniper: "Bought in the launch's first blocks",
};

const UNPRICED_TEXT: Record<NonNullable<PreCallReport['unpriced']>, string> = {
  quote_not_converted: 'Not checked: this coin trades against a token EKO does not price, so buy and sell amounts cannot be measured.',
  no_price: 'No trades recorded on this coin yet.',
};

const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function preCallPath(coin: string, callTs: number, windowMin: number): string {
  return `/v2/coins/${coin}/precall?at=${Math.floor(callTs)}&windowMin=${windowMin}`;
}

export function formatUtcClock(tsSec: number): string {
  const date = new Date(tsSec * 1000);
  return Number.isFinite(date.getTime()) ? `${date.toISOString().slice(11, 16)} UTC` : '—';
}

export function formatMoney(a: { native: number; usd: number | null }, native: string): string {
  if (a.usd !== null) return formatCompactUsd(a.usd);
  const abs = Math.abs(a.native);
  const n = abs >= 100 ? Math.round(a.native).toLocaleString('en-US') : String(Number(a.native.toPrecision(3)));
  return `${n} ${native}`;
}

export function formatPct(pct: number): string {
  return `${Number(pct.toFixed(1))}%`;
}

export function formatOffset(sec: number, dir: 'before' | 'after'): string {
  const whole = Math.max(0, Math.round(sec));
  if (whole < 60) return `${whole}s ${dir}`;
  if (whole < 3600) return `${Math.round(whole / 60)}m ${dir}`;
  return `${Math.round(whole / 360) / 10}h ${dir}`;
}

export function preCallSummary(r: PreCallReport): string {
  if (r.unpriced) return UNPRICED_TEXT[r.unpriced];
  const clock = formatUtcClock(r.callTs);
  if (r.preBuyers === 0) return `No wallets bought in the ${r.windowMin} min before ${clock}.`;
  const who = `${r.preBuyers} ${r.preBuyers === 1 ? 'wallet' : 'wallets'}`;
  const bought = formatMoney(r.preBought, r.native);
  if (r.sellersAfter === 0) return `${who} bought ${bought} in the ${r.windowMin} min before ${clock}; none sold after.`;
  return `${who} bought ${bought} in the ${r.windowMin} min before ${clock}; ${r.sellersAfter} sold ${formatMoney(r.soldAfter, r.native)} (${formatPct(r.dumpedSharePct)} of those tokens) after.`;
}

function toLocalInputValue(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseLocalDateTime(value: string): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function CopyButton({ wallet }: { wallet: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = () => {
    void navigator.clipboard?.writeText(wallet).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  return (
    <button type="button" className="btn btn-sm" aria-label={`Copy ${wallet}`} title="Copy address" onClick={copy}>
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

export function PreCallView({ reply: r }: { reply: PreCallReport }) {
  const since = new Date(r.history.since * 1000).toISOString().slice(0, 16).replace('T', ' ');
  return (
    <div className="pc-results">
      <p className="pc-lead">{preCallSummary(r)}</p>
      {!r.unpriced && r.wallets.length > 0 && (
        <div className="pc-table" role="table" aria-label="Wallets that bought before the call">
          <div className="pc-row pc-head" role="row">
            <span role="columnheader">Wallet</span>
            <span role="columnheader" className="r">Bought before</span>
            <span role="columnheader" className="r">Sold after</span>
            <span role="columnheader"><span className="sr-only">Copy</span></span>
          </div>
          {r.wallets.map(w => {
            const href = explorerAddress(w.wallet);
            return (
              <div className="pc-row" role="row" key={w.wallet}>
                <span role="cell" className="pc-who">
                  {href ? (
                    <a className="addr" href={href} target="_blank" rel="noopener noreferrer" title={w.wallet}>
                      {shortAddr(w.wallet)}
                    </a>
                  ) : (
                    <span className="addr" title={w.wallet}>{shortAddr(w.wallet)}</span>
                  )}
                  {w.roles.map(role => (
                    <span key={role} className={`pc-role pc-${role}`} title={ROLE_TITLE[role]}>
                      {ROLE_WORD[role]}
                    </span>
                  ))}
                </span>
                <span role="cell" className="pc-cell r" data-label="Bought before">
                  <span className="num pc-amt">{formatMoney(w.preBought, r.native)}</span>
                  <span className="pc-sub">{formatOffset(w.firstBuySecBefore, 'before')}</span>
                </span>
                <span role="cell" className="pc-cell r" data-label="Sold after">
                  {w.postSells > 0 ? (
                    <>
                      <span className={`num pc-amt${w.dumpedAfter ? ' pc-dumped' : ''}`}>
                        {formatMoney(w.postSold, r.native)}
                      </span>
                      <span className={`pc-sub${w.dumpedAfter ? ' pc-dumped' : ''}`}>
                        {formatPct(w.soldPct)} sold · {formatOffset(w.firstSellSecAfter ?? 0, 'after')}
                      </span>
                    </>
                  ) : (
                    <span className="pc-sub">No sells</span>
                  )}
                </span>
                <span role="cell" className="pc-act">
                  <CopyButton wallet={w.wallet} />
                </span>
              </div>
            );
          })}
        </div>
      )}
      <p className="pc-note">
        {r.preBuyers > r.wallets.length && (
          <>Showing top {r.wallets.length} of {r.preBuyers} pre-call buyers by post-call selling. </>
        )}
        {!r.history.complete && (
          <>Counted since EKO started following this coin ({since} UTC). </>
        )}
        {PRECALL_DISCLAIMER}
      </p>
    </div>
  );
}

export function PreCallPanel({ coin }: { coin: string }) {
  const [windowMin, setWindowMin] = useState<PreCallWindowMin>(15);
  const [customDt, setCustomDt] = useState('');
  const [activePreset, setActivePreset] = useState<number | null>(null);
  const [lastCallTs, setLastCallTs] = useState<number | null>(null);
  const [reply, setReply] = useState<PreCallReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Populate local datetime input on client mount without firing any API call.
  useEffect(() => {
    setCustomDt(prev => prev || toLocalInputValue(Date.now() - 30 * 60 * 1000));
  }, []);

  // Reset results if the inspected coin changes; never auto-query on mount.
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setReply(null);
    setError(null);
    setLoading(false);
    setActivePreset(null);
    setLastCallTs(null);
    return () => {
      abortRef.current?.abort();
    };
  }, [coin]);

  async function runQuery(callTs: number, winMin: PreCallWindowMin, presetMin: number | null) {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setActivePreset(presetMin);
    setLastCallTs(callTs);
    setLoading(true);
    setError(null);
    try {
      const data = await fetchParsed(preCallPath(coin, callTs, winMin), PreCallReportSchema, { signal: ac.signal });
      if (!ac.signal.aborted) {
        setReply(data);
        setLoading(false);
      }
    } catch (e: unknown) {
      if (!ac.signal.aborted) {
        setReply(null);
        setLoading(false);
        setError(
          e instanceof ApiError && e.status === 404 && e.message
            ? e.message
            : 'Pre-call check is not available right now. Try again in a minute.',
        );
      }
    }
  }

  function handlePreset(min: number) {
    const callTs = Math.floor(Date.now() / 1000) - min * 60;
    setCustomDt(toLocalInputValue(callTs * 1000));
    void runQuery(callTs, windowMin, min);
  }

  function handleWindow(winMin: PreCallWindowMin) {
    setWindowMin(winMin);
    if (lastCallTs !== null) void runQuery(lastCallTs, winMin, activePreset);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseLocalDateTime(customDt);
    if (parsed === null) return;
    void runQuery(parsed, windowMin, null);
  }

  const canCheck = !loading && parseLocalDateTime(customDt) !== null;

  return (
    <section className="panel pc" aria-label="Pre-call check">
      <div className="pc-head-bar">
        <h2>Pre-call check</h2>
        <p className="pc-hint">Pick a call time to see which wallets bought just before it and sold after.</p>
      </div>
      <div className="pc-controls">
        <div className="pc-presets" role="group" aria-label="Quick call time">
          {PRECALL_PRESETS.map(p => (
            <button
              key={p.min}
              type="button"
              className="btn btn-sm"
              aria-pressed={activePreset === p.min}
              disabled={loading}
              onClick={() => handlePreset(p.min)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <form className="pc-custom" onSubmit={handleSubmit}>
          <label className="pc-field">
            <span className="pc-label">Call time</span>
            <input
              type="datetime-local"
              value={customDt}
              aria-label="Call timestamp"
              onChange={e => {
                setCustomDt(e.target.value);
                setActivePreset(null);
              }}
            />
          </label>
          <div className="pc-field">
            <span className="pc-label">Before call</span>
            <div className="seg pc-win" role="group" aria-label="Lookback window">
              {PRECALL_WINDOWS.map(w => (
                <button
                  key={w}
                  type="button"
                  aria-pressed={windowMin === w}
                  disabled={loading}
                  onClick={() => handleWindow(w)}
                >
                  {w}m
                </button>
              ))}
            </div>
          </div>
          <button type="submit" className="btn btn-sm btn-primary pc-check" disabled={!canCheck}>
            Check
          </button>
        </form>
      </div>
      {loading && <div className="skel pc-skel" role="status" aria-label="Checking pre-call activity" />}
      {!loading && error && <p className="pc-note pc-error" role="alert">{error}</p>}
      {!loading && !error && reply && <PreCallView reply={reply} />}
    </section>
  );
}

export default PreCallPanel;
