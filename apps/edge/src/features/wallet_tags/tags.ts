import { getAddress, zeroAddress, type Address, type Hex } from 'viem';
import { launchGroups } from '../../bundles.js';
import { tradeWallets } from '../../flow-stats.js';
import { findSnipers } from '../../snipers.js';
import type { CoinState } from '../../tracker.js';
import { BURN_SINKS } from '../../burn.js';

/**
 * Wallet tags: what a coin's own trades and transfers say about a wallet, never who is behind it (no agent, crew or
 * human claim). Pure: the funding lookups come in as a function (the history store's traced funders).
 *
 * - dev: the deployer, and wallets whose traced first funding came from the deployer.
 * - sniper: net buyers in the chain's launch window (snipers.ts; the deployer is not one).
 * - bundle: wallets in a bundle the coin's own transfers show (bundles.ts: one transaction bought for several of them, or
 *   tokens passed between them, reaching a launch buyer), or early buyers whose traced funder (not a hub) paid enough of
 *   them within the funding window: bundle_dump's own grouping. Buying in the same block is not enough: copy traders and
 *   snipers all buy in the same few blocks of a 0.1 s chain.
 * - top10: the ten largest holders now (pool, launcher, burn and the chain's protocol addresses are not holders).
 * - fresh: a traced wallet first funded shortly before its first buy of this coin.
 */
export type WalletTag = 'dev' | 'bundle' | 'sniper' | 'top10' | 'fresh';
/** Draw and list order: a wallet's first tag in this order is the one its marker shows. */
export const TAG_ORDER: readonly WalletTag[] = ['dev', 'bundle', 'sniper', 'top10', 'fresh'];
export type TagGap = 'fresh' | 'funded_bundles';

export interface TaggedWallet { wallet: Address; tags: WalletTag[]; why: Partial<Record<WalletTag, string>> }
/** `native`: the trade's size in the chain's native coin (ETH on Robinhood), null for a coin quoted in another token. */
export interface TagMarker { ts: number; block: number; tx: Hex; wallet: Address; side: 'buy' | 'sell'; native: number | null; usd: number | null; tags: WalletTag[] }
export interface WalletTags { wallets: TaggedWallet[]; markers: TagMarker[]; unavailable: TagGap[] }

/** A wallet's traced first funding: undefined when never traced; `hub` when that funder paid many traced wallets. */
export type FundingLookup = (wallet: string) => { funder: string | null; fundedTs: number | null; hub: boolean } | undefined;

export interface TagOptions {
  /** Addresses that are the protocol, not traders or holders (ChainAdapter.excluded). */
  excluded: readonly Address[];
  /** The chain's launch-sniper window in blocks (ChainProfile.sniperBlocks). */
  sniperBlocks: number;
  /** bundle_dump's config (the chain's playbooks). */
  bundle: { firstBlocks: number; fundingWindowH: number; minWallets: number };
  funding?: FundingLookup;
  /** The native coin's USD price; null leaves marker sizes unknown. */
  nativeUsd: number | null;
  /** First funded at most this long before the first buy (default a day). */
  freshSec?: number;
}

const DEAD = BURN_SINKS;
/** Wallets looked up for funding (fresh, funded bundles, dev-funded): the earliest buyers, the top ten and the deployer. */
export const FUNDING_LOOKUPS = 400;
const rank = (t: WalletTag) => TAG_ORDER.indexOf(t);
const hours = (sec: number) => sec < 3600 ? `${Math.max(1, Math.round(sec / 60))} min` : `${Math.round(sec / 360) / 10} h`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function walletTags(coin: CoinState, o: TagOptions): WalletTags {
  const creator = coin.creator.toLowerCase();
  const skip = new Set([...DEAD, coin.token, coin.manager, coin.launcher, ...(coin.curve ? [coin.curve.address] : []), ...o.excluded].map(a => a.toLowerCase()));
  const supply = coin.supply > 0n ? coin.supply : 1n;
  const pct = (v: bigint) => Number((v * 1_000_000n) / supply) / 10_000;
  const tags = new Map<string, TaggedWallet>();
  const tag = (wallet: string, t: WalletTag, why: string) => {
    const w = wallet.toLowerCase(), e = tags.get(w) ?? { wallet: getAddress(w), tags: [], why: {} };
    if (!e.tags.includes(t)) { e.tags.push(t); e.why[t] = why; }
    tags.set(w, e);
  };

  // Who traded: each trade's wallet from the transaction's transfers (flow-stats.ts), and each wallet's first buy.
  const trades = [...coin.trades].sort((a, b) => a.block - b.block || a.ts - b.ts);
  const walletOf = tradeWallets(coin, new Set(trades.map(t => t.tx.toLowerCase())), o.excluded);
  const firstBuy = new Map<string, { block: number; ts: number }>();
  for (const t of trades) {
    const w = t.side === 'buy' ? walletOf.get(t.tx.toLowerCase())?.buy : undefined;
    if (w && !firstBuy.has(w)) firstBuy.set(w, { block: t.block, ts: t.ts });
  }

  // Holders now, from every transfer since the mint.
  const balance = new Map<string, bigint>();
  for (const f of coin.flows) { balance.set(f.from, (balance.get(f.from) ?? 0n) - f.value); balance.set(f.to, (balance.get(f.to) ?? 0n) + f.value); }
  const top10 = [...balance].filter(([w, v]) => v > 0n && !skip.has(w)).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).slice(0, 10);

  tag(creator, 'dev', 'Deployed this coin');
  for (const s of findSnipers(coin, [...o.excluded], {}, o.sniperBlocks))
    tag(s.wallet, 'sniper', `Bought ${s.block - coin.block === 0 ? 'in the launch block' : `${s.block - coin.block} ${s.block - coin.block === 1 ? 'block' : 'blocks'} after launch`} (first ${o.sniperBlocks} blocks)`);
  top10.forEach(([w, v], i) => tag(w, 'top10', `Holder #${i + 1} · ${pct(v)}% of supply`));

  // Bundles from the coin's own transfers: one transaction bought for several wallets, or passed tokens between them.
  const inWindow = (block: number) => block >= coin.block && block - coin.block < o.bundle.firstBlocks;
  for (const b of launchGroups(coin, { excluded: o.excluded, firstBlocks: o.bundle.firstBlocks, minWallets: o.bundle.minWallets }).bundles) {
    const others = b.wallets.length - 1, rest = `${others} other ${others === 1 ? 'wallet' : 'wallets'}`;
    for (const w of b.wallets) if (w !== creator) tag(w, 'bundle', b.oneTx?.bought.includes(w)
      ? `Bought in one transaction with ${b.oneTx.wallets - 1} other ${b.oneTx.wallets === 2 ? 'wallet' : 'wallets'} (a bundle of ${b.wallets.length})`
      : b.launchWallets.includes(w) ? `Bought at launch in a bundle with ${rest}` : `Received tokens a bundle bought at launch (a bundle of ${b.wallets.length})`);
  }

  const unavailable: TagGap[] = [];
  if (!o.funding) unavailable.push('fresh', 'funded_bundles');
  else {
    const lookups = new Set([creator, ...[...firstBuy.keys()].slice(0, FUNDING_LOOKUPS), ...top10.map(([w]) => w)]);
    const groups = new Map<string, string[]>(), freshSec = o.freshSec ?? 86_400;
    for (const w of lookups) {
      const f = o.funding(w), buy = firstBuy.get(w);
      if (!f) continue;
      const funder = f.funder?.toLowerCase();
      if (funder === creator && w !== creator) tag(w, 'dev', 'First funded by the deployer');
      if (buy && f.fundedTs !== null && f.fundedTs <= buy.ts && buy.ts - f.fundedTs <= freshSec && w !== creator)
        tag(w, 'fresh', `First funded ${hours(buy.ts - f.fundedTs)} before its first buy`);
      // bundle_dump's funded group: an early buy, funded by a non-hub before it and within the funding window.
      if (funder && !f.hub && buy && inWindow(buy.block) && f.fundedTs !== null && f.fundedTs <= buy.ts && buy.ts - f.fundedTs <= o.bundle.fundingWindowH * 3600)
        groups.set(funder, [...(groups.get(funder) ?? []), w]);
    }
    for (const [funder, wallets] of groups) {
      if (wallets.length < o.bundle.minWallets) continue;
      for (const w of wallets) if (w !== creator) tag(w, 'bundle', `Funded by ${short(getAddress(funder))} with ${wallets.length - 1} other early ${wallets.length === 2 ? 'buyer' : 'buyers'}`);
    }
  }
  for (const e of tags.values()) e.tags.sort((a, b) => rank(a) - rank(b));

  // Every trade by a tagged wallet, oldest first.
  const priced = o.nativeUsd && coin.quote === zeroAddress ? o.nativeUsd : null;
  const markers: TagMarker[] = [];
  for (const t of trades) {
    const w = walletOf.get(t.tx.toLowerCase())?.[t.side], e = w ? tags.get(w) : undefined;
    if (!e) continue;
    markers.push({ ts: t.ts, block: t.block, tx: t.tx, wallet: e.wallet, side: t.side,
      native: coin.quote === zeroAddress ? Math.round(t.hype * 1e6) / 1e6 : null, usd: priced ? Math.round(t.hype * priced * 100) / 100 : null, tags: e.tags });
  }
  markers.sort((a, b) => a.ts - b.ts || a.block - b.block);
  const wallets = [...tags.values()].sort((a, b) => rank(a.tags[0]!) - rank(b.tags[0]!) || a.wallet.localeCompare(b.wallet));
  return { wallets, markers, unavailable };
}

/** The markers between `from` and `to` (unix s), the newest `max` of them. */
export function markersBetween(markers: readonly TagMarker[], from: number, to: number, max: number) {
  const inRange = markers.filter(m => m.ts >= from && m.ts <= to);
  return { markers: inRange.slice(-max), truncated: inRange.length > max };
}
