import { useEffect, useRef, useState } from 'react';
import { Seg, UntrustedText } from '../../components/ui';
import { DYOR } from '../../copy';
import { ApiError, fetchParsed, MOCKS } from '../../lib/api';
import { useWalletState } from '../../lib/walletState';
import {
  ExitReplySchema, exitPath, formatPct, formatQuote, formatTokens, formatUsdApprox, parseAmount, parsePct, PCT_CHOICES, REASON_TEXT,
  type ExitAsk, type ExitReply,
} from './model';
import './exit-check.css';

/**
 * Exit check on the coin page (under the chart): simulate selling your own amount before you sell. Tokens, or a share
 * of the connected wallet's balance. The edge answers from a read-only simulation (apps/edge/src/features/exit_check).
 */
/** In the coin page's tool row (`close` given) it is the panel alone; elsewhere a key row that opens it. */
export function ExitCheck({ coin, close }: { coin: string; close?: () => void }) {
  // The connected wallet, as wagmi reports it (WalletRuntime bridges useConnection into this store).
  const connected = useWalletState(s => s.address);
  // Mock mode only (demos, update films): a holder from the feature's example data stands in for a connected wallet.
  const [stand, setStand] = useState<string>();
  useEffect(() => { if (MOCKS && !connected) void import('./demo').then(m => setStand(m.DEMO_HOLDER)); }, [connected]);
  const wallet = connected ?? stand;
  const tool = !!close, [open, setOpen] = useState(tool), [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<ExitReply | null>(null), [error, setError] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => () => lifetime.current?.abort(), []);
  useEffect(() => { setReply(null); setError(null); }, [coin]);

  const run = (ask: ExitAsk) => {
    lifetime.current?.abort();
    const ac = new AbortController(); lifetime.current = ac;
    setBusy(true); setError(null);
    void fetchParsed(exitPath(coin, ask), ExitReplySchema, { signal: ac.signal })
      .then(r => { if (!ac.signal.aborted) setReply(r); })
      .catch((e: unknown) => {
        if (ac.signal.aborted) return;
        setReply(null);
        setError(e instanceof ApiError && e.status >= 400 && e.status < 500 && e.message ? e.message : 'The exit check is not available right now. Try again in a minute.');
      })
      .finally(() => { if (!ac.signal.aborted) setBusy(false); });
  };

  return <>
    {!tool && <div className="chart-flowkeys xc-key">
      <span className="muted">Exit check</span>
      <button type="button" className="btn btn-sm" aria-expanded={open} aria-controls="xc-panel" onClick={() => setOpen(o => !o)}>{open ? 'Close' : 'Check a sell'}</button>
      <span className="cc-hint">Simulate selling your amount before you sell</span>
    </div>}
    {open && <section id="xc-panel" className="xc-panel" aria-label="Exit check">
      <p className="xc-intro">See what selling your amount would return right now, its price impact and the fees and taxes it pays. EKO simulates the sell: nothing is signed or sent.</p>
      <ExitForm wallet={wallet} busy={busy} onCheck={run} />
      {error && <p className="xc-error" role="alert">{error}</p>}
      <div aria-live="polite">{reply && <ExitResult reply={reply} />}</div>
    </section>}
  </>;
}

/** The amount: tokens typed in, or (with a wallet connected) a share of what the wallet holds. */
export function ExitForm({ wallet, busy, onCheck }: { wallet?: string | undefined; busy: boolean; onCheck: (ask: ExitAsk) => void }) {
  // A share of the wallet by default once one is connected; the trader's own pick after that.
  const [picked, setPicked] = useState<'tokens' | 'pct' | null>(null), [amount, setAmount] = useState(''), [pct, setPct] = useState('100');
  const [error, setError] = useState<string | null>(null);
  const mode = picked ?? (wallet ? 'pct' : 'tokens'), byShare = mode === 'pct' && !!wallet;
  return <form className="xc-form" aria-label="Amount to sell" onSubmit={e => {
    e.preventDefault(); setError(null);
    if (byShare) { const p = parsePct(pct); if ('error' in p) setError(p.error); else onCheck({ kind: 'pct', wallet: wallet!, pct: p.pct }); return; }
    const a = parseAmount(amount); if ('error' in a) setError(a.error); else onCheck({ kind: 'tokens', amount: a.amount });
  }}>
    {wallet && <Seg label="Amount by" value={mode} onChange={v => setPicked(v === 'pct' ? 'pct' : 'tokens')}
      options={[{ value: 'pct', label: 'Share of my wallet' }, { value: 'tokens', label: 'Tokens' }]} />}
    {byShare
      ? <div className="xc-field"><label><span className="eyebrow">Share of your balance (%)</span>
          <input className="input" value={pct} onChange={e => setPct(e.target.value)} inputMode="decimal" autoComplete="off" /></label>
          <span className="xc-chips">{PCT_CHOICES.map(p => <button type="button" key={p} className="btn btn-sm" aria-pressed={pct === String(p)} onClick={() => setPct(String(p))}>{p}%</button>)}</span></div>
      : <div className="xc-field"><label><span className="eyebrow">Tokens to sell</span>
          <input className="input" value={amount} onChange={e => setAmount(e.target.value)} placeholder="1,250,000" inputMode="decimal" autoComplete="off" spellCheck={false} /></label></div>}
    <button className="btn primary" type="submit" disabled={busy}>{busy ? 'Checking…' : 'Check'}</button>
    {error && <p className="xc-error" role="alert">{error}</p>}
  </form>;
}

/** What the simulated sell said. */
export function ExitResult({ reply: r }: { reply: ExitReply }) {
  const symbol = r.symbol.text ? <>$<UntrustedText value={r.symbol} /></> : 'tokens', q = r.quote?.symbol ?? 'ETH';
  const selling = <>{formatTokens(r.amount)} {symbol}{r.holding && <> ({formatPct(r.holding.pct).replace(/\.0+%$/, '%')} of the {formatTokens(r.holding.balance)} your wallet holds)</>}</>;
  const block = r.block !== null ? `block ${r.block.toLocaleString('en-US')}` : 'the latest block';
  const foot = (moves: boolean) => <p className="xc-note">Simulated at {block}.{moves ? ' Prices move, and a real sell can return less.' : ''} {DYOR}</p>;
  if (r.status === 'not_checked') {
    return <div className={`xc-result ${r.reason === 'not_held' ? '' : 'xc-unchecked'}`}>
      <h3>{r.reason === 'not_held' ? 'Nothing to sell' : 'Not checked'}</h3>
      <p>{r.reason ? REASON_TEXT[r.reason] : r.message}</p>
    </div>;
  }
  if (r.status === 'cannot_sell') {
    const smaller = r.smallerSells ? ' A small sell went through at the same block, so a smaller amount may sell.' : '';
    return <div className="xc-result xc-danger">
      <h3>{r.why === 'pool_limit' ? 'The pool cannot take this amount' : r.why !== 'no_liquidity' && r.smallerSells ? 'This amount cannot be sold right now' : 'This coin cannot be sold'}</h3>
      {r.why === 'no_liquidity' ? <p>Its pool has no liquidity left, so selling {selling} returns nothing.</p>
        : r.why === 'pool_limit' ? <p>Selling {selling} would stop part way: the pool holds too little to pay for that many tokens.{smaller}</p>
        : <p>Selling {selling} reverted in the simulation.{smaller}</p>}
      {foot(false)}
    </div>;
  }
  const usd = (x: { usd: number | null } | undefined) => x?.usd != null ? ` (about ${formatUsdApprox(x.usd)})` : '';
  return <div className="xc-result">
    <h3>You would get about <span className="num">{formatQuote(r.out?.quote ?? 0, q)}</span>{usd(r.out)}</h3>
    <dl className="xc-kv">
      <div><dt>Selling</dt><dd>{selling}</dd></div>
      {r.atPrice && <div><dt>At the current price</dt><dd className="num">{formatQuote(r.atPrice.quote, q)}{usd(r.atPrice)}</dd></div>}
      <div><dt>Price impact</dt><dd className="num">{r.priceImpactPct != null ? formatPct(r.priceImpactPct) : 'Not measured'}</dd></div>
      <div><dt>Fees and taxes</dt><dd className="num">{r.feesPct != null ? formatPct(r.feesPct) : 'Not measured'}</dd></div>
      {r.totalPct !== undefined && <div><dt>Below the current price</dt><dd className="num">{formatPct(r.totalPct)}</dd></div>}
    </dl>
    {foot(true)}
  </div>;
}

export default ExitCheck;
