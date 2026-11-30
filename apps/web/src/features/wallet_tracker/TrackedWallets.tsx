import { useCallback, useEffect, useState } from 'react';
import type { Untrusted } from '@eko/shared';
import { UntrustedText, VerdictChip } from '../../components/ui';
import { Link } from '../../lib/Link';
import { api, ApiError, fetchParsed, MOCKS } from '../../lib/api';
import { formatAge, formatUsd } from '../../lib/format';
import { BUILD_NETWORK } from '../../lib/deployment';
import { uniqueKeys } from '../../lib/keys';
import { useWatch } from '../../store/watch';
import {
  addLocal, asUntrusted, cleanNickname, FeedSchema, loadLocal, localItem, MAX_ANONYMOUS, MAX_SIGNED_IN, NICKNAME_MAX, parseWallet, saveLocal,
  shortAddress, TrackedListSchema, TrackedWalletSchema, type FeedRow, type LocalWallet, type TrackedWallet,
} from './model';
import './wallet-tracker.css';

// Mock mode (demos, update films) ticks faster: its example trades land every few seconds.
const REFRESH_MS = MOCKS ? 4000 : 10_000;
/** The native currency a trade moved, to three significant digits (0.412, 1.25, 0.00031). */
export const formatNative = (n: number) => n >= 1000 ? Math.round(n).toLocaleString('en-US') : String(Number(n.toPrecision(3)));
const message = (e: unknown, fallback: string) => e instanceof ApiError && e.message ? e.message : fallback;

/** The add form: an address, an optional nickname, and (signed in) whether to alert on its buys. */
export function AddWallet({ signedIn, count, limit, busy, onAdd }: { signedIn: boolean; count: number; limit: number; busy: boolean; onAdd: (wallet: string, nickname: string, alerts: boolean) => Promise<string | null> }) {
  const [wallet, setWallet] = useState(''), [nickname, setNickname] = useState(''), [alerts, setAlerts] = useState(false), [error, setError] = useState<string | null>(null);
  const full = count >= limit;
  return <form className="wt-add" aria-label="Track a wallet" onSubmit={e => {
    e.preventDefault(); setError(null);
    const parsed = parseWallet(wallet);
    if ('error' in parsed) { setError(parsed.error); return; }
    void onAdd(parsed.wallet, cleanNickname(nickname), alerts).then(err => { if (err) setError(err); else { setWallet(''); setNickname(''); setAlerts(false); } });
  }}>
    <label className="wt-field wt-field-wallet"><span className="eyebrow">Wallet address</span>
      <input className="input" value={wallet} onChange={e => setWallet(e.target.value)} placeholder="0x…" autoComplete="off" spellCheck={false} inputMode="text" required /></label>
    <label className="wt-field"><span className="eyebrow">Nickname</span>
      <input className="input" value={nickname} onChange={e => setNickname(e.target.value)} maxLength={NICKNAME_MAX} placeholder="Optional" autoComplete="off" /></label>
    {signedIn && <label className="wt-check"><input type="checkbox" checked={alerts} onChange={e => setAlerts(e.target.checked)} />Alert me when it buys</label>}
    <button className="btn primary" type="submit" disabled={busy || full}>Track wallet</button>
    <p className="wt-count" aria-live="polite">{count} of {limit} wallets{full ? ' · remove one to add another' : ''}</p>
    {error && <p className="wt-error" role="alert">{error}</p>}
  </form>;
}

/** The wallets being tracked, nickname first (user text, shown inert), with remove and the alert switch. */
export function WalletList({ items, signedIn, pending, onAlerts, onRemove }: { items: TrackedWallet[]; signedIn: boolean; pending: readonly string[]; onAlerts: (w: TrackedWallet, on: boolean) => void; onRemove: (w: TrackedWallet) => void }) {
  if (!items.length) return <p className="empty">No wallets yet. Paste an address above to start.</p>;
  return <ul className="wt-wallets">{items.map(w => {
    const busy = pending.includes(w.wallet);
    return <li key={w.wallet}>
      <div className="wt-id">{w.nickname.text ? <UntrustedText value={w.nickname} className="wt-nick" /> : <span className="wt-nick">{shortAddress(w.wallet)}</span>}
        <Link className="wt-addr" to={`/scan/${w.wallet}`} title={w.wallet}>{shortAddress(w.wallet)}</Link></div>
      <div className="wt-actions">
        {signedIn && <label className="wt-check"><input type="checkbox" checked={w.alerts} disabled={busy} onChange={e => onAlerts(w, e.target.checked)} />Alert on buys</label>}
        <button className="btn" disabled={busy} onClick={() => onRemove(w)} aria-label={`Stop tracking ${w.nickname.text || w.wallet}`}>Remove</button>
      </div>
    </li>;
  })}</ul>;
}

/** What tracked wallets bought and sold, newest first, each with the coin's current verdict and a link to check it. */
export function TradeFeed({ rows, names, nowSec }: { rows: FeedRow[]; names: ReadonlyMap<string, Untrusted>; nowSec: number }) {
  if (!rows.length) return <p className="empty">No trades from these wallets on coins EKO follows in the last day. New trades show up here as they land.</p>;
  const keys = uniqueKeys(rows, r => `${r.tx}:${r.coin}:${r.side}`);
  return <ol className="wt-feed">{rows.map((r, i) => {
    const name = r.nickname?.text ? r.nickname : names.get(r.wallet.toLowerCase());
    return <li key={keys[i]} className="wt-trade">
      <div className="wt-trade-who">{name?.text ? <UntrustedText value={name} className="wt-nick" /> : <span className="wt-nick">{shortAddress(r.wallet)}</span>}
        <time dateTime={new Date(r.ts * 1000).toISOString()}>{formatAge(nowSec - r.ts)} ago</time></div>
      <div className="wt-trade-what">
        <span className={`wt-side ${r.side}`}>{r.side === 'buy' ? 'Bought' : 'Sold'}</span>
        <span className="wt-usd">{r.usd === null ? 'size unknown' : formatUsd(r.usd.toFixed(2))}</span>
        {r.native !== undefined && <span className="wt-native">{formatNative(r.native)} {BUILD_NETWORK.nativeSymbol}</span>}
        <span className="wt-of">of</span>
        {r.symbol.text ? <UntrustedText value={r.symbol} className="wt-coin" /> : <span className="wt-coin">{shortAddress(r.coin)}</span>}
        <VerdictChip level={r.verdict} />
      </div>
      <Link className="btn wt-check-link" to={`/coin/${r.coin}`}>Check before you ape</Link>
    </li>;
  })}</ol>;
}

export default function TrackedWallets() {
  const owner = useWatch(s => s.owner), signedIn = !!owner;
  // A tracked-buy alert (alerts channel) means a new trade: read the feed at once rather than at the next poll.
  const lastAlert = useWatch(s => s.alerts.find(a => a.kind === 'wallet_trade')?.id ?? null);
  const [items, setItems] = useState<TrackedWallet[]>([]), [local, setLocal] = useState<LocalWallet[]>(() => loadLocal());
  const [rows, setRows] = useState<FeedRow[]>([]), [loaded, setLoaded] = useState(false), [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string[]>([]), [nowSec, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const list = signedIn ? items : local.map(localItem);
  const walletsKey = signedIn ? '' : local.map(w => w.wallet).join(',');

  useEffect(() => {
    if (!signedIn) { setItems([]); return; }
    const controller = new AbortController();
    fetchParsed('/tracked-wallets', TrackedListSchema, { signal: controller.signal }).then(r => setItems(r.items)).catch(e => { if (!controller.signal.aborted) setError(message(e, 'Could not load your tracked wallets.')); });
    return () => controller.abort();
  }, [owner, signedIn]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setNow(Math.floor(Date.now() / 1000));
    if (!signedIn && !walletsKey) { setRows([]); setLoaded(true); return; }
    const path = signedIn ? '/tracked-wallets/feed' : `/tracked-wallets/feed?wallets=${walletsKey}`;
    try { setRows((await fetchParsed(path, FeedSchema, { signal, background: true })).rows); setLoaded(true); }
    catch (e) { if (!signal?.aborted) setError(message(e, 'Could not load the feed. It will try again shortly.')); }
  }, [signedIn, walletsKey]);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => { if (typeof document === 'undefined' || document.visibilityState === 'visible') void refresh(controller.signal); }, REFRESH_MS);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh, items.length, lastAlert]);

  const busy = (wallet: string, on: boolean) => setPending(p => on ? [...p, wallet] : p.filter(x => x !== wallet));
  const save = async (wallet: string, nickname: string, alerts: boolean): Promise<string | null> => {
    setError(null);
    if (!signedIn) {
      const next = addLocal(local, wallet, nickname);
      if ('error' in next) return next.error;
      setLocal(next); saveLocal(next); return null;
    }
    busy(wallet, true);
    try {
      const saved = await fetchParsed('/tracked-wallets', TrackedWalletSchema, { method: 'POST', body: { wallet, nickname, alerts } });
      setItems(xs => [saved, ...xs.filter(x => x.wallet !== saved.wallet)]); return null;
    } catch (e) { return message(e, 'Could not save the wallet. Try again.'); }
    finally { busy(wallet, false); }
  };
  const remove = async (w: TrackedWallet) => {
    setError(null);
    if (!signedIn) { const next = local.filter(x => x.wallet !== w.wallet); setLocal(next); saveLocal(next); return; }
    busy(w.wallet, true);
    try { await api(`/tracked-wallets/${w.wallet}`, { method: 'DELETE' }); setItems(xs => xs.filter(x => x.wallet !== w.wallet)); setRows(rs => rs.filter(r => r.wallet.toLowerCase() !== w.wallet)); }
    catch (e) { setError(message(e, 'Could not remove the wallet. Try again.')); }
    finally { busy(w.wallet, false); }
  };
  const toggle = (w: TrackedWallet, alerts: boolean) => {
    const before = items;
    setItems(xs => xs.map(x => x.wallet === w.wallet ? { ...x, alerts } : x));
    void save(w.wallet, w.nickname.text, alerts).then(err => { if (err) { setItems(before); setError(err); } });
  };

  const names = new Map(list.map(w => [w.wallet.toLowerCase(), w.nickname.text ? w.nickname : asUntrusted('')]));
  return <div className="shell-page wt-page">
    <div className="page-head"><h1>Tracked wallets</h1>
      <p>Follow any wallet and see what it buys and sells on the coins EKO follows, with each coin&rsquo;s current verdict. A wallet&rsquo;s trades are not advice and say nothing about what a coin will do: check the coin before you trade.</p></div>
    {!signedIn && <div className="connect-card wt-guest"><p>Signed out, up to {MAX_ANONYMOUS} wallets are kept in this browser only. Connect and verify your wallet to track up to {MAX_SIGNED_IN}, on any device, and get an alert when one buys.</p>
      <button className="btn" onClick={() => window.dispatchEvent(new Event('eko:open-wallet'))}>Connect wallet</button></div>}
    <AddWallet signedIn={signedIn} count={list.length} limit={signedIn ? MAX_SIGNED_IN : MAX_ANONYMOUS} busy={false} onAdd={save} />
    {error && <p className="wt-error" role="alert">{error}</p>}
    <div className="wt-grid">
      <section className="wt-panel" aria-labelledby="wt-feed-title"><h2 id="wt-feed-title">Trades</h2>
        {loaded ? <TradeFeed rows={rows} names={names} nowSec={nowSec} /> : <p role="status">Loading trades…</p>}</section>
      <section className="wt-panel" aria-labelledby="wt-list-title"><h2 id="wt-list-title">Wallets</h2>
        <WalletList items={list} signedIn={signedIn} pending={pending} onAlerts={toggle} onRemove={w => void remove(w)} />
        {signedIn && <p className="wt-meta">Alerts appear in the alerts drawer while EKO is open. <button className="btn" onClick={() => window.dispatchEvent(new Event('eko:open-alerts'))}>Open alerts</button></p>}</section>
    </div>
  </div>;
}
