import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { ChartCore } from '../../components/chart/chartCore';
import { anchorTime } from '../../components/chart/coinMath';
import { formatCompactUsd } from '../../lib/format';
import { pick } from '../../lib/chain';
import { uniqueKeys } from '../../lib/keys';
import { layoutMarkers, MAX_PER_VIEW, TAG_META, TAG_ONE, TAGS, tagsFor, useTagStore, walletIndex, watchTags, type Layout, type TaggedWallet, type TagMarker, type WalletTag, type WalletTags } from './model';
import './tags.css';

/**
 * The coin page's wallet tags: markers on the price chart (one canvas over the plot, repainted only when the view
 * moves, never per pointer move), the key with its toggles, and badges next to wallets in the Flow and Trades tabs.
 */
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const NATIVE = pick({ elysium: 'HYPE', robinhood: 'ETH' });
/** A trade's size: the native amount (ETH on Robinhood) with USD beside it, whichever the reply has. */
export function tradeSize(m: Pick<TagMarker, 'native' | 'usd'>) {
  const n = m.native, native = n == null || n <= 0 ? '' : `${n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : Number(n.toPrecision(2))} ${NATIVE}`;
  const usd = m.usd === null ? '' : formatCompactUsd(m.usd);
  return native && usd ? `${native} (${usd})` : native || usd;
}
const R = 5, STEP = 11, GAP = 9;

/** What `paintTags` needs from the chart core (its coordinate contract). */
export type TagCore = Pick<ChartCore, 'data' | 'L' | 'T' | 'paneWidth' | 'mainPaneHeight' | 'xForIndex' | 'yForPrice'>;

/** Where a placed marker sits: under a buy's candle, over a sell's, stacked away from it. */
export function markerPoint(core: TagCore, index: number, side: 'buy' | 'sell', stack: number): { x: number; y: number } | null {
  const bar = core.data[index], x = core.xForIndex(index), y = bar ? core.yForPrice(side === 'buy' ? bar.l : bar.h) : null;
  if (!bar || y === null) return null;
  return { x, y: side === 'buy' ? y + GAP + stack * STEP : y - GAP - stack * STEP };
}

/** Paint a layout: a disc in the tag's colour with its letter, ringed green (buy) or red (sell); "+n" past a stack. */
export function paintTags(c: CanvasRenderingContext2D, core: TagCore, layout: Layout) {
  c.save(); c.beginPath(); c.rect(core.L, core.T, core.paneWidth(), core.mainPaneHeight() - core.T); c.clip();
  c.font = '700 7px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.lineWidth = 1.25;
  for (const p of layout.placed) {
    const at = markerPoint(core, p.index, p.side, p.stack);
    if (!at) continue;
    c.beginPath(); c.arc(at.x, at.y, R, 0, Math.PI * 2); c.fillStyle = TAG_META[p.tag].color; c.fill();
    c.strokeStyle = p.side === 'buy' ? '#19d99f' : '#f0445a'; c.stroke();
    c.fillStyle = '#04111a'; c.fillText(TAG_META[p.tag].letter, at.x, at.y + 0.5);
  }
  c.font = '600 8px sans-serif'; c.fillStyle = '#9fb3c4';
  for (const m of layout.more) {
    const stacked = layout.placed.filter(p => p.index === m.index && p.side === m.side).length, at = markerPoint(core, m.index, m.side, stacked);
    if (at) c.fillText(`+${m.n}`, at.x, at.y);
  }
  if (layout.hidden > 0) {
    c.textAlign = 'start'; c.font = '11px sans-serif'; c.fillStyle = '#7c8997';
    c.fillText(`${layout.placed.length} of ${layout.placed.length + layout.hidden} tagged trades shown here · zoom in for the rest`, core.L + 8, core.T + 10);
  }
  c.restore();
}

/** The chart overlay. */
export function TagLayer({ coin, core }: { coin: string; core: ChartCore }) {
  const canvas = useRef<HTMLCanvasElement>(null), data = useTagStore(s => tagsFor(s, coin)), shown = useTagStore(s => s.shown);
  const [hover, setHover] = useState<{ x: number; items: TagMarker[] } | null>(null);
  useEffect(() => watchTags(coin), [coin]);
  useLayoutEffect(() => {
    const markers = data?.markers ?? [];
    const indexOf = (m: TagMarker) => { const t = anchorTime(m.ts, core.tf), i = core.indexAtOrBefore(t); return i >= 0 && core.data[i]?.ts === t ? i : null; };
    let lastKey = '', lastHover = -2;
    const sync = () => {
      const el = canvas.current;
      if (!el) return;
      const w = el.clientWidth, h = el.clientHeight, last = core.data.at(-1);
      // Repaint only when what the markers sit on moves: the view, the price scale, the data or the size.
      const key = [core.data.length, core.tf, last?.ts, last?.h, last?.l, core.view.s, core.view.e, core.scale, core.shift, core.opts.log, w, h].join('|');
      if (key !== lastKey) {
        lastKey = key; lastHover = -2;
        const dpr = window.devicePixelRatio || 1;
        if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) { el.width = Math.round(w * dpr); el.height = Math.round(h * dpr); }
        const c = el.getContext('2d');
        if (c) { c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h); if (markers.length) paintTags(c, core, layoutMarkers(markers, indexOf, core.view, shown)); }
      }
      // The hovered candle's tagged trades (read from the crosshair, so the chart keeps its own pointer handling).
      if (core.hoverIndex !== lastHover) {
        lastHover = core.hoverIndex;
        const bar = core.data[core.hoverIndex], items = bar ? markers.filter(m => m.tags.some(t => shown[t]) && indexOf(m) === core.hoverIndex) : [];
        setHover(items.length ? { x: core.xForIndex(core.hoverIndex), items } : null);
      }
    };
    sync();
    const off = core.onRedraw(sync);
    return () => { off(); };
  }, [core, data, shown]);
  const width = canvas.current?.clientWidth ?? 0;
  return <>
    <canvas ref={canvas} className="wtag-layer" aria-hidden="true" />
    {hover && <div className="wtag-tip" role="status" style={{ left: Math.max(8, Math.min(width - 312, hover.x + 12)) }}>
      {(items => { const keys = uniqueKeys(items, m => `${m.tx}:${m.side}:${m.wallet}`); return items.map((m, i) => { const tag = m.tags.find(t => shown[t])!; return <p key={keys[i]}>
        <TagDot tag={tag} /><b>{TAG_ONE[tag]}</b> {m.side} {tradeSize(m)} <span className="addr">{short(m.wallet)}</span></p>; }); })(hover.items.slice(-5).reverse())}
      {hover.items.length > 5 && <p className="muted">+{hover.items.length - 5} more on this candle</p>}
    </div>}
  </>;
}

export function TagDot({ tag }: { tag: WalletTag }) {
  return <svg className="wtag-dot" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5.4" fill={TAG_META[tag].color} /><text x="6" y="6.5" textAnchor="middle" dominantBaseline="middle" fontSize="7" fontWeight="700" fill="#04111a">{TAG_META[tag].letter}</text></svg>;
}

/** Wallets per tag, for the key. */
export function tagCounts(data: WalletTags | null): Record<WalletTag, number> {
  const n = { dev: 0, bundle: 0, sniper: 0, top10: 0, fresh: 0 };
  for (const w of data?.wallets ?? []) for (const t of w.tags) n[t]++;
  return n;
}

/** The chart's key and toggles. */
export function TagKey({ coin }: { coin: string }) {
  const data = useTagStore(s => tagsFor(s, coin)), shown = useTagStore(s => s.shown), toggle = useTagStore(s => s.toggle);
  useEffect(() => watchTags(coin), [coin]);
  return <TagKeyView data={data} shown={shown} onToggle={toggle} />;
}
export function TagKeyView({ data, shown, onToggle }: { data: WalletTags | null; shown: Record<WalletTag, boolean>; onToggle: (tag: WalletTag) => void }) {
  const counts = tagCounts(data);
  return <div className="chart-flowkeys wtag-key" role="group" aria-label="Wallet tags on the chart">
    <span className="muted">Wallet tags</span>
    {TAGS.map(t => <label className="check" key={t} title={TAG_META[t].hint}>
      <input type="checkbox" checked={shown[t]} onChange={() => onToggle(t)} /><TagDot tag={t} />{TAG_META[t].word}{data && <span className="muted num">{counts[t]}</span>}</label>)}
    {data?.unavailable.length ? <span className="muted">Fresh wallets and funded bundles need funding history this server does not keep.</span> : null}
    {data?.truncated && <span className="muted">Latest {data.markers.length.toLocaleString('en-US')} tagged trades</span>}
    <span className="cc-hint">Up to {MAX_PER_VIEW} markers per view · what wallets did, not who they are</span>
  </div>;
}

const indexes = new WeakMap<WalletTags, ReturnType<typeof walletIndex>>();
const indexOf = (data: WalletTags) => { let i = indexes.get(data); if (!i) { i = walletIndex(data); indexes.set(data, i); } return i; };

/** Badges after a wallet address. */
export function WalletTagBadges({ coin, wallet }: { coin: string; wallet: string }) {
  const data = useTagStore(s => tagsFor(s, coin));
  useEffect(() => watchTags(coin), [coin]);
  return <TagBadges tagged={data ? indexOf(data).get(wallet.toLowerCase()) : undefined} />;
}
export function TagBadges({ tagged }: { tagged: TaggedWallet | undefined }) {
  if (!tagged) return null;
  return <span className="wtag-badges">{tagged.tags.map(t => <span key={t} className="wtag" title={tagged.why[t]} style={{ '--wtag': TAG_META[t].color } as CSSProperties}>{TAG_ONE[t]}</span>)}</span>;
}
