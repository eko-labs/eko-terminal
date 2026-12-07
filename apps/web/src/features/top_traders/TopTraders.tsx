import { useEffect, useState } from 'react';
import { CHAIN_NETWORK, NETWORKS } from '@eko/shared';
import { DYOR } from '../../copy';
import { api, ApiError, fetchParsed } from '../../lib/api';
import { CHAIN_KEY } from '../../lib/chain';
import { navigate } from '../../lib/router';
import { useApp } from '../../store/app';
import { useShell } from '../../store/shell';
import { useWatch } from '../../store/watch';
import {
  afterLaunch, ALL_ROWS, FIRST_ROWS, followInBrowser, money, pnlSplit, ROLE_TITLE, ROLE_WORD, summary, supplyPct, TopTradersSchema, topTradersPath,
  UNPRICED_TEXT, type TopTraders as Reply, type Trader,
} from './model';
import './top-traders.css';

/**
 * Top traders: a section in the coin page's "Who's in" tab. One plain sentence, then the five wallets that made the
 * most on this coin (twenty on request), each marked deployer, sniper or bundle, with Follow (wallet tracker on) or Copy.
 */
const EXPLORER = NETWORKS[CHAIN_NETWORK[CHAIN_KEY]].explorerUrl;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pnlTone = (n: number) => (n > 0 ? ' up' : n < 0 ? ' down' : '');

export function TopTraders({ coin }: { coin: string }) {
  const [reply, setReply] = useState<Reply | null>(null), [error, setError] = useState<string | null>(null);
  // Follow goes through the wallet tracker while its flag is on; otherwise each row offers Copy.
  const tracker = useShell(s => !!s.config?.flags.wallet_tracker);
  useEffect(() => {
    const ac = new AbortController();
    setReply(null); setError(null);
    fetchParsed(topTradersPath(coin), TopTradersSchema, { signal: ac.signal, background: true }).then(setReply)
      .catch((e: unknown) => { if (!ac.signal.aborted) setError(e instanceof ApiError && e.status === 404 && e.message ? e.message : 'Top traders are not available right now. Try again in a minute.'); });
    return () => ac.abort();
  }, [coin]);
  if (error) return <p className="tt-note">{error}</p>;
  if (!reply) return <div className="skel tt-skel" aria-label="Loading top traders" />;
  return <TopTradersView reply={reply} tracker={tracker} />;
}

export function TopTradersView({ reply: r, tracker }: { reply: Reply; tracker: boolean }) {
  const [all, setAll] = useState(false);
  if (r.unpriced) return <p className="tt-lead">{UNPRICED_TEXT[r.unpriced]}</p>;
  const rows = all ? r.traders : r.traders.slice(0, FIRST_ROWS);
  const split = rows.length > 0 ? pnlSplit(rows) : null;
  const since = new Date(r.history.since * 1000).toISOString().slice(0, 16).replace('T', ' ');
  return <div className="tt">
    <p className="tt-lead">{summary(r)}</p>
    {split && <div className="tt-split" aria-label="Realized and paper profit across top traders">
      <div className="tt-split-stats">
        <div className="tt-split-pair">
          <div className="tt-split-item">
            <span className="tt-split-k"><span className="tt-dot tt-dot-cashed" aria-hidden="true" />Cashed out (realized)</span>
            <span className={`num tt-split-v${pnlTone(split.realized.native)}`}>{money(split.realized, r.native, true)}</span>
          </div>
          <div className="tt-split-item">
            <span className="tt-split-k"><span className="tt-dot tt-dot-paper" aria-hidden="true" />On paper (unrealized)</span>
            <span className={`num tt-split-v${pnlTone(split.unrealized.native)}`}>{money(split.unrealized, r.native, true)}</span>
          </div>
        </div>
        <span className="tt-split-meta">
          Top {rows.length}
          {split.cashedSharePct !== null
            ? ` · ${split.cashedSharePct}% cashed out`
            : split.paperOnlyCount > 0 && split.cashedOutCount === 0
              ? ' · All gains on paper'
              : split.cashedOutCount > 0 && split.unrealized.native <= 0
                ? ' · Profits cashed out'
                : ''}
        </span>
      </div>
      {split.cashedSharePct !== null && <div className="tt-bar" role="img" aria-label={`${split.cashedSharePct}% cashed out, ${100 - split.cashedSharePct}% on paper`}>
        <span className="tt-bar-cashed" style={{ width: `${split.cashedSharePct}%` }} />
        <span className="tt-bar-paper" />
      </div>}
    </div>}
    {rows.length > 0 && <div className="tt-table" role="table" aria-label="Top traders on this coin">
      <div className="tt-row tt-head" role="row">
        <span role="columnheader">Wallet</span><span role="columnheader" className="r">Profit</span><span role="columnheader" className="r">Cashed out</span><span role="columnheader" className="r">On paper</span><span role="columnheader" className="r">Put in</span>
        <span role="columnheader">First buy</span><span role="columnheader" className="r">Buys / sells</span><span role="columnheader" className="r">Holds</span><span role="columnheader"><span className="sr-only">Follow or copy</span></span>
      </div>
      {rows.map(t => <Row key={t.wallet} t={t} native={r.native} tracker={tracker} />)}
    </div>}
    {r.traders.length > FIRST_ROWS && <button type="button" className="btn btn-sm tt-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? `Show ${FIRST_ROWS}` : `Show ${Math.min(ALL_ROWS, r.traders.length)}`}</button>}
    <p className="tt-note">
      Profit is what a wallet's sells returned plus what it still holds at today's price, less what it paid.
      {!r.history.complete && <> Counted since EKO started following this coin ({since} UTC): tokens moved before then have no known cost.</>}
      {r.transferOnly > 0 && <> {r.transferOnly} {r.transferOnly === 1 ? 'wallet' : 'wallets'} only received tokens by transfer, with no known cost, so {r.transferOnly === 1 ? 'it is' : 'they are'} not ranked.</>}
      {' '}{DYOR}
    </p>
  </div>;
}

function Row({ t, native, tracker }: { t: Trader; native: string; tracker: boolean }) {
  const noCashed = t.sells === 0 && t.realized.native === 0;
  const noPaper = !t.holds && t.unrealized.native === 0;
  return <div className="tt-row" role="row">
    <span role="cell" className="tt-who">
      <span className="tt-rank num">{t.rank}</span>
      <a className="addr" href={`${EXPLORER}/address/${t.wallet}`} target="_blank" rel="noopener noreferrer" title={t.wallet}>{short(t.wallet)}</a>
      {t.roles.map(role => <span key={role} className={`tt-role tt-${role}`} title={ROLE_TITLE[role]}>{ROLE_WORD[role]}</span>)}
    </span>
    <span role="cell" className={`r num tt-profit${pnlTone(t.profit.native)}`} data-label="Profit">{money(t.profit, native, true)}</span>
    <span role="cell" className={`r num tt-pnl${noCashed ? '' : pnlTone(t.realized.native)}`} data-label="Cashed out">
      {noCashed ? <span className="muted">—</span> : money(t.realized, native, true)}
    </span>
    <span role="cell" className={`r num tt-pnl${noPaper ? '' : pnlTone(t.unrealized.native)}`} data-label="On paper">
      {noPaper ? <span className="muted">—</span> : money(t.unrealized, native, true)}
    </span>
    <span role="cell" className="r num" data-label="Put in">{money(t.spent, native)}</span>
    <span role="cell" className="tt-first" data-label="First buy">{afterLaunch(t.firstBuySec)}</span>
    <span role="cell" className="r num" data-label="Buys / sells">{t.buys} / {t.sells}</span>
    <span role="cell" className="r num" data-label="Holds" title={t.receivedTokens ? 'Some of its tokens came by transfer, with no known cost: they are left out of its profit.' : undefined}>
      {t.holds ? `${supplyPct(t.heldPct)} of supply` : <span className="muted">Sold out</span>}</span>
    <span role="cell" className="tt-act">{tracker ? <Follow wallet={t.wallet} /> : <Copy wallet={t.wallet} />}</span>
  </div>;
}

function Copy({ wallet }: { wallet: string }) {
  const toast = useApp(s => s.toast);
  return <button type="button" className="btn btn-sm" aria-label={`Copy ${wallet}`} title="Copy address"
    onClick={() => void navigator.clipboard?.writeText(wallet).then(() => toast({ kind: 'ok', title: 'Address copied' })).catch(() => toast({ kind: 'error', title: 'Could not copy the address.' }))}>Copy</button>;
}

/** Follow with the wallet tracker: its API when signed in, this browser's short list when not. */
function Follow({ wallet }: { wallet: string }) {
  const toast = useApp(s => s.toast), signedIn = useWatch(s => !!s.owner);
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const done = (already: boolean) => {
    setState('done');
    toast({ kind: 'ok', title: already ? `Already following ${short(wallet)}` : `Following ${short(wallet)}`, body: 'Its trades show in Tracked wallets.', action: { label: 'Open', run: () => navigate('/wallets') } });
  };
  const follow = async () => {
    if (!signedIn) { const r = followInBrowser(wallet); if (typeof r === 'object') toast({ kind: 'warn', title: r.error }); else done(r === 'already'); return; }
    setState('busy');
    try {
      const mine = await api<{ items?: { wallet: string }[] }>('/tracked-wallets');
      if (mine.items?.some(w => w.wallet.toLowerCase() === wallet.toLowerCase())) { done(true); return; }
      await api('/tracked-wallets', { method: 'POST', body: { wallet: wallet.toLowerCase(), nickname: '', alerts: false } });
      done(false);
    } catch (e) {
      setState('idle');
      toast({ kind: 'error', title: e instanceof ApiError && e.message ? e.message : 'Could not follow this wallet. Try again.' });
    }
  };
  return <button type="button" className={`btn btn-sm${state === 'done' ? '' : ' primary'}`} disabled={state !== 'idle'} aria-label={`Follow ${wallet}`} onClick={() => void follow()}>
    {state === 'done' ? 'Following' : state === 'busy' ? 'Following…' : 'Follow'}</button>;
}

export default TopTraders;
