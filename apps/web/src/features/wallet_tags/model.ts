import { z } from 'zod';
import { create } from 'zustand';
import { fetchParsed } from '../../lib/api';

/**
 * Wallet tags (flag `wallet_tags`): facts from the coin's own trades and transfers, served by the edge at
 * /v2/coins/:address/tags. They say what a wallet did (deployed, sniped, bundled, holds, was just funded), never who is
 * behind it.
 */
export const TAGS = ['dev', 'bundle', 'sniper', 'top10', 'fresh'] as const;
export type WalletTag = (typeof TAGS)[number];
export const TAG_META: Record<WalletTag, { word: string; letter: string; color: string; hint: string }> = {
  dev: { word: 'Dev', letter: 'D', color: '#ffb547', hint: 'The deployer, and wallets it first funded' },
  bundle: { word: 'Bundles', letter: 'B', color: '#b48cff', hint: 'Early buyers in one block, or funded by one wallet' },
  sniper: { word: 'Snipers', letter: 'S', color: '#5aabff', hint: 'Bought in the launch blocks' },
  top10: { word: 'Top 10', letter: 'T', color: '#e6edf3', hint: 'The ten largest holders now' },
  fresh: { word: 'Fresh', letter: 'F', color: '#9be15d', hint: 'First funded shortly before its first buy (traced wallets only)' },
};
/** One wallet's tag, singular, as a badge reads. */
export const TAG_ONE: Record<WalletTag, string> = { dev: 'Dev', bundle: 'Bundle', sniper: 'Sniper', top10: 'Top 10', fresh: 'Fresh' };

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const Tag = z.enum(TAGS);
export const TaggedWalletSchema = z.object({ wallet: Address, tags: z.array(Tag).min(1), why: z.partialRecord(Tag, z.string()) });
export const TagMarkerSchema = z.object({ ts: z.number(), block: z.number(), tx: z.string(), wallet: Address, side: z.enum(['buy', 'sell']), native: z.number().nullable().optional(), usd: z.number().nullable(), tags: z.array(Tag).min(1) });
export const WalletTagsSchema = z.object({
  version: z.literal(2), coin: Address, asOfBlock: z.number(), wallets: z.array(TaggedWalletSchema), markers: z.array(TagMarkerSchema),
  truncated: z.boolean(), unavailable: z.array(z.enum(['fresh', 'funded_bundles'])),
});
export type WalletTags = z.infer<typeof WalletTagsSchema>;
export type TagMarker = z.infer<typeof TagMarkerSchema>;
export type TaggedWallet = z.infer<typeof TaggedWalletSchema>;

/** Markers drawn per view at most, and stacked per candle side at most (the rest count as "+n"). */
export const MAX_PER_VIEW = 120, MAX_STACK = 3;

// ---- Toggles: which tags show, kept in this browser only.
const SAVED = 'eko.walletTags.v1';
const ALL_ON: Record<WalletTag, boolean> = { dev: true, bundle: true, sniper: true, top10: true, fresh: true };
function loadShown(): Record<WalletTag, boolean> {
  try { const v = JSON.parse(localStorage.getItem(SAVED) ?? 'null') as Partial<Record<WalletTag, boolean>> | null; return { ...ALL_ON, ...(v ?? {}) }; } catch { return ALL_ON; }
}

interface TagState {
  byCoin: Record<string, { data: WalletTags | null; at: number; failed: boolean }>;
  shown: Record<WalletTag, boolean>;
  toggle(tag: WalletTag): void;
}
export const useTagStore = create<TagState>((set, get) => ({
  byCoin: {}, shown: loadShown(),
  toggle(tag) { const shown = { ...get().shown, [tag]: !get().shown[tag] }; set({ shown }); try { localStorage.setItem(SAVED, JSON.stringify(shown)); } catch { /* not kept */ } },
}));

// ---- Loading: one request per coin at a time, refreshed every 30 s while anything on the page shows the tags.
export const REFRESH_MS = 30_000;
const inFlight = new Map<string, Promise<void>>(), watchers = new Map<string, { n: number; timer: ReturnType<typeof setInterval> }>();
const keyOf = (coin: string) => coin.toLowerCase();
export function loadTags(coin: string, force = false): Promise<void> {
  const k = keyOf(coin), have = useTagStore.getState().byCoin[k];
  if (!force && have && Date.now() - have.at < REFRESH_MS) return Promise.resolve();
  const running = inFlight.get(k);
  if (running) return running;
  const job = fetchParsed(`/v2/coins/${encodeURIComponent(coin)}/tags`, WalletTagsSchema, { background: true })
    .then(data => { useTagStore.setState(s => ({ byCoin: { ...s.byCoin, [k]: { data, at: Date.now(), failed: false } } })); })
    // Tags are extra: a failed read leaves the chart as it is (the last tags stay until the next refresh).
    .catch(() => { useTagStore.setState(s => ({ byCoin: { ...s.byCoin, [k]: { data: s.byCoin[k]?.data ?? null, at: Date.now(), failed: true } } })); })
    .finally(() => inFlight.delete(k));
  inFlight.set(k, job);
  return job;
}
/** Keep a coin's tags loaded while the caller is mounted; returns the release. */
export function watchTags(coin: string): () => void {
  const k = keyOf(coin), w = watchers.get(k);
  if (w) w.n++;
  else watchers.set(k, { n: 1, timer: setInterval(() => void loadTags(coin, true), REFRESH_MS) });
  void loadTags(coin);
  return () => { const e = watchers.get(k); if (!e) return; if (--e.n <= 0) { clearInterval(e.timer); watchers.delete(k); } };
}
export const tagsFor = (s: TagState, coin: string) => s.byCoin[keyOf(coin)]?.data ?? null;

/** A wallet's tags by lowercase address. */
export function walletIndex(data: WalletTags | null): Map<string, TaggedWallet> {
  return new Map((data?.wallets ?? []).map(w => [w.wallet.toLowerCase(), w]));
}

// ---- Layout: which markers to draw in the visible bars, pure (tested without a canvas).
export interface Placed { index: number; side: 'buy' | 'sell'; tag: WalletTag; stack: number; marker: TagMarker }
export interface Layout { placed: Placed[]; /** Per bar and side, markers not drawn ("+n"). */ more: { index: number; side: 'buy' | 'sell'; n: number }[]; hidden: number }
const rank = (t: WalletTag) => TAGS.indexOf(t);

/**
 * The markers to draw for bars s..e: each marker sits on the candle holding its time (`indexOf`), shows its first tag
 * that is switched on, stacks up to MAX_STACK per candle side (the most telling tag, then the largest, first), and no
 * more than `max` in the whole view (the same order decides which).
 */
export function layoutMarkers(markers: readonly TagMarker[], indexOf: (m: TagMarker) => number | null, view: { s: number; e: number }, shown: Record<WalletTag, boolean>,
  max = MAX_PER_VIEW, perSide = MAX_STACK): Layout {
  const lo = Math.max(0, Math.floor(view.s)), hi = Math.ceil(view.e);
  const groups = new Map<string, { index: number; side: 'buy' | 'sell'; items: { m: TagMarker; tag: WalletTag }[] }>();
  for (const m of markers) {
    const tag = m.tags.find(t => shown[t]);
    if (!tag) continue;
    const index = indexOf(m);
    if (index === null || index < lo || index >= hi) continue;
    const key = `${index}:${m.side}`, g = groups.get(key) ?? { index, side: m.side, items: [] };
    g.items.push({ m, tag }); groups.set(key, g);
  }
  const order = (a: { m: TagMarker; tag: WalletTag }, b: { m: TagMarker; tag: WalletTag }) => rank(a.tag) - rank(b.tag) || (b.m.usd ?? 0) - (a.m.usd ?? 0) || b.m.ts - a.m.ts;
  // Candidates: the top `perSide` of each candle side; the view's cap then keeps the best of those.
  const candidates: (Placed & { order: { m: TagMarker; tag: WalletTag } })[] = [];
  for (const g of groups.values()) {
    g.items.sort(order);
    g.items.slice(0, perSide).forEach((it, stack) => candidates.push({ index: g.index, side: g.side, tag: it.tag, stack, marker: it.m, order: it }));
  }
  candidates.sort((a, b) => order(a.order, b.order) || a.stack - b.stack);
  const kept = candidates.slice(0, max), drawn = new Map<string, number>();
  for (const p of kept) { const k = `${p.index}:${p.side}`; drawn.set(k, (drawn.get(k) ?? 0) + 1); }
  // Restack what survived the cap so each side's stack has no gaps.
  const next = new Map<string, number>();
  const placed = kept.sort((a, b) => a.index - b.index || a.stack - b.stack).map(({ order: _, ...p }) => { const k = `${p.index}:${p.side}`, stack = next.get(k) ?? 0; next.set(k, stack + 1); return { ...p, stack }; });
  const more = [...groups.values()].map(g => ({ index: g.index, side: g.side, n: g.items.length - (drawn.get(`${g.index}:${g.side}`) ?? 0) })).filter(x => x.n > 0 && drawn.has(`${x.index}:${x.side}`));
  const total = [...groups.values()].reduce((n, g) => n + g.items.length, 0);
  return { placed, more, hidden: total - placed.length };
}
