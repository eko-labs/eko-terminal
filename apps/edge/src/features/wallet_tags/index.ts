import { isAddress } from 'viem';
import type { Feature, FeatureContext } from '../index.js';
import type { CoinState } from '../../tracker.js';
import { limiter } from '../../accounts.js';
import { activityKey, usdBucket } from '../../memo.js';
import { indexRepeatEarlyBuyers, smartBuyersInCoin, type RepeatEarlyBuyer } from '../../smart-wallets.js';
import { markersBetween, walletTags, type FundingLookup, type WalletTags } from './tags.js';

/**
 * Wallet tags on the chart (flag `wallet_tags`): GET /v2/coins/:address/tags and GET /v2/coins/:address/smart-buyers.
 * Factual tags only (deployer, launch snipers, bundles, top holders, fresh wallets, repeat early buyers), computed from
 * what the checks already keep: no RPC per request. The /v1 markers route (agent / crew / human labels) is unchanged.
 */
/** Markers per reply: the chart draws fewer still per view (the web side caps them). */
export const MAX_MARKERS = 1500;
/** Repeat early-buyer index cache lifetime in seconds. */
const SMART_INDEX_TTL_SEC = 60;

/** One computation per coin until activity changes, the price crosses a bucket or a minute passes. */
const memo = new WeakMap<CoinState, { key: string; value: WalletTags }>();

export function register({ app, edge, store }: Pick<FeatureContext, 'app' | 'edge' | 'store'>) {
  const funding: FundingLookup | undefined = store ? (w) => {
    const f = store.funder(w);
    return f ? { funder: f.funder, fundedTs: f.fundedTs, hub: f.funder ? store.isHub(f.funder) : false } : undefined;
  } : undefined;
  const tagsOf = (coin: CoinState): WalletTags => {
    const ctx = edge.ctx(), key = `${activityKey(coin)}:${usdBucket(ctx.hypeUsd)}:${Math.floor(ctx.nowSec / 60)}`;
    const hit = memo.get(coin);
    if (hit?.key === key) return hit.value;
    const value = walletTags(coin, { excluded: edge.chain.excluded(coin), sniperBlocks: edge.chain.profile.sniperBlocks,
      bundle: edge.chain.profile.playbooks.bundle_dump, nativeUsd: ctx.hypeUsd, ...(funding ? { funding } : {}) });
    memo.set(coin, { key, value });
    return value;
  };

  let smartCache: { at: number; index: Map<string, RepeatEarlyBuyer> } | null = null;
  const smartBuyersMemo = new WeakMap<CoinState, { key: string; value: ReturnType<typeof smartBuyersInCoin> }>();
  const smartBuyersLimit = limiter(120, 60_000);
  const smartIndex = (nowSec: number): Map<string, RepeatEarlyBuyer> => {
    if (smartCache && nowSec >= smartCache.at && nowSec - smartCache.at < SMART_INDEX_TTL_SEC) return smartCache.index;
    const coins = edge.tracker.coins?.values() ?? [];
    const index = indexRepeatEarlyBuyers(coins, c => new Set(edge.chain.excluded(c).map(a => a.toLowerCase())));
    smartCache = { at: nowSec, index };
    return index;
  };

  app.get<{ Params: { address: string }; Querystring: { from?: string; to?: string } }>('/v2/coins/:address/tags', async (req, reply) => {
    const { address } = req.params;
    if (!isAddress(address, { strict: false })) return reply.code(400).send({ error: 'bad_request', message: 'Not an address.' });
    const coin = edge.tracker.coin(address);
    if (!coin) return reply.code(404).send({ error: 'not_found', message: `EKO follows ${edge.chain.profile.text.launches} from the last 24 hours on ${edge.chain.profile.name}; this coin is not one of them yet.` });
    const ctx = edge.ctx(), from = Number(req.query.from ?? 0), to = Number(req.query.to ?? ctx.nowSec);
    const t = tagsOf(coin);
    return { version: 2, coin: coin.token, asOfBlock: ctx.head, wallets: t.wallets,
      ...markersBetween(t.markers, Number.isFinite(from) ? from : 0, Number.isFinite(to) ? to : ctx.nowSec, MAX_MARKERS), unavailable: t.unavailable };
  });

  app.get<{ Params: { address: string } }>('/v2/coins/:address/smart-buyers', async (req, reply) => {
    if (!smartBuyersLimit(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many requests; slow down.' });
    const { address } = req.params;
    if (!isAddress(address, { strict: false })) return reply.code(400).send({ error: 'bad_request', message: 'Not an address.' });
    const coin = edge.tracker.coin(address);
    if (!coin) return reply.code(404).send({ error: 'not_found', message: `EKO follows ${edge.chain.profile.text.launches} from the last 24 hours on ${edge.chain.profile.name}; this coin is not one of them yet.` });
    const ctx = edge.ctx();
    const index = smartIndex(ctx.nowSec);
    const key = `${activityKey(coin)}:${smartCache?.at ?? 0}`;
    const hit = smartBuyersMemo.get(coin);
    let buyers: ReturnType<typeof smartBuyersInCoin>;
    if (hit?.key === key) {
      buyers = hit.value;
    } else {
      const excluded = new Set(edge.chain.excluded(coin).map(a => a.toLowerCase()));
      buyers = smartBuyersInCoin(coin, index, excluded);
      smartBuyersMemo.set(coin, { key, value: buyers });
    }
    return { version: 1, coin: coin.token, asOfBlock: ctx.head, buyers };
  });
}

export default { register } satisfies Feature;
