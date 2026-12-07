import { useEffect, useState } from 'react';
import { z } from 'zod';
import type { CoinCard, RadarRow, Verdict } from '@eko/shared';
import { GlanceTile, type GlanceTone } from '../../components/GlanceTile';
import { GlanceRow } from '../../components/coinSlots';
import { fetchParsed } from '../../lib/api';
import { formatCompactUsd } from '../../lib/format';
import { exitMeasured, sellCheckNotAvailable, sellCheckOf } from '../../lib/sellCheck';
import { useShell } from '../../store/shell';
import { HolderQualitySchema, holderQualityPath, type HolderQuality } from './HolderQualityPanel';
import { playbookName, usd } from './radarModel';
import { PARTLY_CHECKED } from '../../copy/availability';

/** Minimal schema for GET /v2/coins/:address/top-traders?limit=5 (kept self-contained so core never imports a feature folder). */
const GlanceAmountSchema = z.object({ native: z.number(), usd: z.number().nullable() });
const TopTradersGlanceSchema = z.object({
  native: z.string().max(8),
  unpriced: z.enum(['quote_not_converted', 'no_price']).optional(),
  traders: z.array(z.object({ realized: GlanceAmountSchema, unrealized: GlanceAmountSchema })),
});
export type TopTradersGlanceData = z.infer<typeof TopTradersGlanceSchema>;

const TOP_TRADERS_GLANCE_LIMIT = 5;
const CACHE_TTL_MS = 20_000;
const CACHE_MAX = 30;
interface CacheEntry<T> { value: T; at: number }
const hqCache = new Map<string, CacheEntry<HolderQuality>>();
const ttCache = new Map<string, CacheEntry<TopTradersGlanceData>>();

function cacheGet<T>(cache: Map<string, CacheEntry<T>>, key: string): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { cache.delete(key); return null; }
  return hit.value;
}
function cacheSet<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, at: Date.now() });
}

function compactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

function glanceMoney(a: { native: number; usd: number | null }, native: string, signed = false): string {
  const sign = signed && (a.usd ?? a.native) > 0 ? '+' : '';
  if (a.usd !== null) return `${sign}${formatCompactUsd(a.usd)}`;
  const n = Math.abs(a.native) >= 100 ? Math.round(a.native).toLocaleString('en-US') : String(Number(a.native.toPrecision(3)));
  return `${sign}${n} ${native}`;
}

const cleanZero = (n: number) => (n === 0 ? 0 : n);
const roundUsd = (n: number) => cleanZero(Math.round(n * 100) / 100);

function sumTopPnl(traders: readonly { realized: { native: number; usd: number | null }; unrealized: { native: number; usd: number | null } }[], limit: number) {
  const slice = traders.slice(0, limit);
  const hasUsd = slice.length > 0 && slice.every(t => t.realized.usd !== null && t.unrealized.usd !== null);
  let realizedNative = 0, unrealizedNative = 0, realizedUsd = 0, unrealizedUsd = 0;
  for (const t of slice) {
    realizedNative += t.realized.native;
    unrealizedNative += t.unrealized.native;
    if (hasUsd) {
      realizedUsd += t.realized.usd!;
      unrealizedUsd += t.unrealized.usd!;
    }
  }
  return {
    realized: { native: cleanZero(realizedNative), usd: hasUsd ? roundUsd(realizedUsd) : null },
    unrealized: { native: cleanZero(unrealizedNative), usd: hasUsd ? roundUsd(unrealizedUsd) : null },
  };
}

/**
 * The coin page's glance row: what a trader takes in within two seconds, before the chart. The page's own tiles are the
 * sell check, pool backing, activity, owner powers and holders; features add theirs between (features.ts glance).
 * Every tile is a label, one short value and one plain line; the detail stays in the tabs below.
 */
const LEVEL: Record<string, { word: string; tone: GlanceTone }> = {
  danger: { word: 'Danger', tone: 'bad' }, monitor: { word: 'Monitor', tone: 'watch' }, clear: { word: 'Clear', tone: 'good' },
  info: { word: 'Info', tone: 'neutral' }, pending: { word: 'Checking', tone: 'neutral' },
};

/** The verdict in a word and its strongest one or two flags, or what it found when there are none. */
export function verdictGlance(verdict: Verdict | undefined): { value: string; line: string; tone: GlanceTone } | null {
  if (!verdict) return null;
  // A Clear grade on part of the coin's history: the holder checks did not run, so it is not a plain Clear.
  if (verdict.level === 'clear' && verdict.historyPartial) return { value: PARTLY_CHECKED, line: 'Holders and early buyers not counted', tone: 'neutral' };
  const level = LEVEL[verdict.level] ?? LEVEL.pending!;
  const flags = [...verdict.playbooks].filter(p => p.level === 'danger' || p.level === 'monitor')
    .sort((a, b) => (a.level === b.level ? 0 : a.level === 'danger' ? -1 : 1)).slice(0, 2).map(p => playbookName(p.id, p.level));
  const line = flags.length ? flags.join(' · ') : verdict.level === 'clear' ? 'No red flags found' : verdict.level === 'pending' ? 'Checks still running' : 'Nothing serious found';
  return { value: level.word, line, tone: level.tone };
}

/** Can you get out: the sell check's answer, and what buying $1K and selling it straight back loses (its round trip). */
export function sellGlance(card: CoinCard | undefined): { value: string; line: string; tone: GlanceTone; gauge?: number } | null {
  if (!card) return null;
  const t = card.tradeability, sell = sellCheckOf(card);
  if (t.honeypot || sell === 'refused') return { value: 'No', line: 'A sell failed in simulation', tone: 'bad' };
  if (sellCheckNotAvailable(card)) return { value: 'Not checked', line: 'No sell check for this pool yet', tone: 'neutral' };
  if (!exitMeasured(card, 'usd1k')) return { value: 'Not checked', line: 'Sell check has not run yet', tone: 'neutral' };
  const cost = Math.round(t.exitCostPct.usd1k * 10) / 10;
  // It sells, but a costly exit is not a plain yes.
  if (cost > 30) return { value: 'Costly', line: `A $1K round trip loses ${cost}%`, tone: 'bad', gauge: cost };
  return { value: 'Yes', line: `A $1K round trip costs ${cost}%`, tone: cost > 10 ? 'watch' : 'good', gauge: cost };
}

/** Who holds it: the top ten's share, with the dev's and the bundles' beside it. */
export function holdersGlance(card: CoinCard | undefined): { value: string; line: string; tone: GlanceTone; gauge?: number } | null {
  if (!card || card.meta?.supply?.unavailable) return null;
  if (card.meta?.supply?.missing?.includes('top10Pct')) return { value: 'Not checked', line: card.meta.supply.flags?.includes('history_partial') ? 'EKO started following it after launch' : 'Holders not counted yet', tone: 'neutral' };
  const s = card.supply, bundles = card.meta?.supply?.missing?.includes('bundlesHeldPct') ? null : s.bundlesHeldPct;
  const line = [`Dev ${s.devPct}%`, ...(bundles !== null ? [`bundles ${bundles}%`] : [])].join(' · ');
  return { value: `${Math.round(s.top10Pct)}%`, line, tone: s.top10Pct > 50 ? 'bad' : s.top10Pct > 25 ? 'watch' : 'good', gauge: s.top10Pct };
}

/** What backs the price: on the curve, how full it is; in a pool, the pool's share of the FDV (the fake market cap
 *  check's own lines: under 0.5% almost nothing backs it, under 2% it is thin). */
export function backingGlance(card: CoinCard | undefined, row: RadarRow | null | undefined): { label: string; value: string; line: string; tone: GlanceTone; gauge?: number } | null {
  if (!row || row.unavailable?.includes('liquidity')) return null;
  const stage = card?.identity.stage, curve = card?.identity.curvePct ?? row.curvePct;
  if (stage === 'curve' && curve !== undefined) return { label: 'Bonding curve', value: `${Math.round(curve)}%`, line: `${usd(row.liquidityUsd)} in the curve, filling toward graduation`, tone: 'neutral', gauge: curve };
  const fdv = row.unavailable?.includes('marketCap') ? undefined : row.marketCapUsd;
  if (!fdv || fdv <= 0) return null;
  const share = row.liquidityUsd / fdv * 100, shown = share < 1 ? Math.round(share * 100) / 100 : Math.round(share * 10) / 10;
  return { label: 'Pool backing', value: `${shown}%`, line: `${usd(row.liquidityUsd)} in its pool behind a ${usd(fdv)} FDV`,
    tone: share < 0.5 ? 'bad' : share < 2 ? 'watch' : 'good', gauge: share };
}

const POWERS = [['canMint', 'Mint more', 'Can mint'], ['canPause', 'Pause trading', 'Can pause'], ['canBlacklist', 'Block wallets', 'Can block'],
  ['canChangeTax', 'Change tax', 'Can tax'], ['upgradeable', 'Change code', 'Upgradeable']] as const;
/** What the owner can still do to holders, in a word; minting, pausing and blocking are red, a tax switch or an upgrade watch. */
export function ownerGlance(card: CoinCard | undefined): { value: string; line: string; tone: GlanceTone } | null {
  if (!card || card.meta?.control?.unavailable) return null;
  const on = POWERS.filter(([k]) => card.control[k]);
  if (!on.length) return { value: 'None', line: 'No mint, pause, blocklist or tax switch', tone: 'good' };
  const hard = on.some(([k]) => k === 'canMint' || k === 'canPause' || k === 'canBlacklist');
  return { value: on.length === 1 ? on[0]![2] : `${on.length} powers`, line: on.map(p => p[1]).join(' · '), tone: hard ? 'bad' : 'watch' };
}

/** Is anyone trading it: the last hour's volume and trades, against the coin's usual hour when EKO has one. */
export function activityGlance(row: RadarRow | null | undefined): { value: string; line: string; tone: GlanceTone } | null {
  if (!row || row.volume1hUsd === undefined || row.unavailable?.includes('volume')) return null;
  const v = row.volume1hUsd, trades = row.trades1h, base = row.volumeBaselineUsd;
  if (v < 1) return { value: '$0', line: 'Nothing traded in the last hour', tone: 'watch' };
  const vs = base && base > 0 ? v / base : undefined;
  const pace = vs === undefined ? null : vs >= 1.5 ? `${vs >= 10 ? Math.round(vs) : Math.round(vs * 10) / 10}× its usual hour` : vs <= 0.5 ? 'quieter than its usual hour' : 'about its usual hour';
  return { value: usd(v), line: [trades !== undefined ? `${trades} ${trades === 1 ? 'trade' : 'trades'}` : null, pace].filter(Boolean).join(' · '), tone: 'neutral' };
}

/** Real holders above the dust cutoff, with the never-bought and dust shares beside it. */
export function realHoldersGlance(hq: HolderQuality | null | undefined): { value: string; line: string; tone: GlanceTone } | null {
  if (!hq || hq.totalHolders === 0) return null;
  const value = compactCount(hq.realHolders);
  const total = compactCount(hq.totalHolders);
  const threshold = hq.thresholdMode === 'supply_pct' && hq.thresholdUsd === null
    ? '0.01% of supply'
    : `$${hq.thresholdUsd ?? 10}`;
  const line = hq.transferOnlyPct === 0 && hq.dustPct === 0
    ? `of ${total} total · all bought ≥${threshold}`
    : `${Math.round(hq.transferOnlyPct)}% never bought · ${Math.round(hq.dustPct)}% dust`;
  const tone: GlanceTone = hq.transferOnlyPct >= 60 || hq.dustPct >= 60
    ? 'bad'
    : hq.transferOnlyPct >= 35 || hq.dustPct >= 40
      ? 'watch'
      : 'good';
  return { value, line, tone };
}

/** Top 5 traders' cashed-out vs. on-paper P&L, warning when unrealized overhang outweighs realized profit. */
export function topTradersGlance(tt: TopTradersGlanceData | null | undefined): { value: string; line: string; tone: GlanceTone } | null {
  if (!tt || tt.unpriced || tt.traders.length === 0) return null;
  const count = Math.min(TOP_TRADERS_GLANCE_LIMIT, tt.traders.length);
  const split = sumTopPnl(tt.traders, TOP_TRADERS_GLANCE_LIMIT);
  const value = `${glanceMoney(split.realized, tt.native, true)} cashed`;
  const line = `${glanceMoney(split.unrealized, tt.native, true)} on paper (top ${count})`;
  const tone: GlanceTone = split.unrealized.native > 0 && split.unrealized.native > Math.max(0, split.realized.native) * 2
    ? 'watch'
    : split.realized.native > 0
      ? 'good'
      : 'neutral';
  return { value, line, tone };
}

export function CoinGlance({ coin, card, verdict, row, guard }: { coin?: string; card: CoinCard | null | undefined; verdict: Verdict | null | undefined; row?: RadarRow | null; guard?: unknown; onVerdict: () => void }) {
  card = card ?? undefined; verdict = verdict ?? undefined;
  const topTradersOn = useShell(s => !!s.config?.flags.top_traders);
  const coinKey = coin?.toLowerCase();
  const [hq, setHq] = useState<HolderQuality | null>(() => (coinKey ? cacheGet(hqCache, coinKey) : null));
  const [tt, setTt] = useState<TopTradersGlanceData | null>(() => (coinKey && topTradersOn ? cacheGet(ttCache, coinKey) : null));

  useEffect(() => {
    if (!coin || !coinKey || typeof fetch !== 'function') { setHq(null); return; }
    const cached = cacheGet(hqCache, coinKey);
    if (cached) { setHq(cached); return; }
    setHq(null);
    const ac = new AbortController();
    void fetchParsed(holderQualityPath(coin), HolderQualitySchema, { signal: ac.signal, background: true })
      .then(data => {
        if (ac.signal.aborted) return;
        cacheSet(hqCache, coinKey, data);
        setHq(data);
      })
      .catch(() => { /* silent: never break the glance bar */ });
    return () => ac.abort();
  }, [coin, coinKey]);

  useEffect(() => {
    if (!coin || !coinKey || !topTradersOn || typeof fetch !== 'function') { setTt(null); return; }
    const cached = cacheGet(ttCache, coinKey);
    if (cached) { setTt(cached); return; }
    setTt(null);
    const ac = new AbortController();
    void fetchParsed(`/v2/coins/${coin}/top-traders?limit=${TOP_TRADERS_GLANCE_LIMIT}`, TopTradersGlanceSchema, { signal: ac.signal, background: true })
      .then(data => {
        if (ac.signal.aborted) return;
        cacheSet(ttCache, coinKey, data);
        setTt(data);
      })
      .catch(() => { /* silent: never break the glance bar */ });
    return () => ac.abort();
  }, [coin, coinKey, topTradersOn]);

  const v = verdictGlance(verdict), sell = sellGlance(card), backing = backingGlance(card, row), activity = activityGlance(row), owner = ownerGlance(card);
  const realHolders = realHoldersGlance(hq), topTraders = topTradersOn ? topTradersGlance(tt) : null;
  // A coin EKO joined late has no holder count: its Top 10 tile would only say "Not checked", so a measured stat takes its place.
  const holders = card?.meta?.supply?.flags?.includes('history_partial') ? null : holdersGlance(card);
  const loading = !card && !verdict && !guard;
  return <GlanceRow tone={v?.tone ?? 'neutral'} own={[
    { order: 10, node: <GlanceTile label="Can you sell?" value={sell?.value ?? 'Not checked'} line={sell?.line} tone={sell?.tone ?? 'neutral'} loading={loading} {...(sell?.gauge !== undefined ? { gauge: sell.gauge } : {})}
      target={{ tab: 'Overview', section: 'coin-tradeability' }} /> },
    ...(backing || loading ? [{ order: 20, node: <GlanceTile label={backing?.label ?? 'Pool backing'} value={backing?.value ?? ''} line={backing?.line} tone={backing?.tone ?? 'neutral'} loading={loading} {...(backing?.gauge !== undefined ? { gauge: backing.gauge } : {})}
      target={{ tab: 'Overview', section: 'coin-liquidity' }} /> }] : []),
    ...(activity || loading ? [{ order: 25, node: <GlanceTile label="Vol 1h" value={activity?.value ?? ''} line={activity?.line} tone={activity?.tone ?? 'neutral'} loading={loading}
      target={{ tab: 'Overview', section: 'coin-flow' }} /> }] : []),
    // An owner who can still mint, pause or block moves up among the first stats; one who cannot sits last.
    ...(owner ? [{ order: owner.tone === 'bad' ? 12 : 75, node: <GlanceTile label="Owner powers" value={owner.value} line={owner.line} tone={owner.tone}
      target={{ tab: 'Overview', section: 'coin-owner' }} /> }] : []),
    ...(realHolders ? [{ order: 55, node: <GlanceTile label="Real holders" value={realHolders.value} line={realHolders.line} tone={realHolders.tone}
      target={{ tab: "Who's in", section: 'coin-holder-quality' }} /> }] : []),
    ...(holders || loading ? [{ order: 60, node: <GlanceTile label="Top 10 hold" value={holders?.value ?? ''} line={holders?.line} tone={holders?.tone ?? 'neutral'} loading={loading} {...(holders?.gauge !== undefined ? { gauge: holders.gauge } : {})}
      target={{ tab: 'Overview', section: 'coin-supply' }} /> }] : []),
    ...(topTraders ? [{ order: 65, node: <GlanceTile label="Top 5 P&L" value={topTraders.value} line={topTraders.line} tone={topTraders.tone}
      target={{ tab: "Who's in", section: 'top-traders' }} /> }] : []),
  ]} />;
}
