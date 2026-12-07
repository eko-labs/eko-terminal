import { isAddress } from 'viem';
import type { Feature, FeatureContext } from '../index.js';
import { positions } from '../../positions.js';
import type { CoinState } from '../../tracker.js';
import { topTraders, type TopTraders } from './traders.js';

/**
 * Top traders (flag `top_traders`): GET /v2/coins/:address/top-traders?limit=. The wallets that made the most on a coin,
 * from the trades and transfers the tracker already holds (positions.ts): no RPC per request.
 */
export const DEFAULT_LIMIT = 20, MAX_LIMIT = 50;

/** One ranking per coin until it trades or transfers, the native coin's price moves or a minute passes. */
const memo = new WeakMap<CoinState, { key: string; value: TopTraders }>();

export function register({ app, edge }: Pick<FeatureContext, 'app' | 'edge'>) {
  const rank = (coin: CoinState, limit: number) => {
    const ctx = edge.ctx(), key = `${coin.trades.length}:${coin.flows.length}:${ctx.hypeUsd}:${Math.floor(ctx.nowSec / 60)}:${limit}`;
    const hit = memo.get(coin);
    if (hit?.key === key) return hit.value;
    const excluded = edge.chain.excluded(coin), book = positions(coin, { excluded });
    const value = topTraders(coin, book, { excluded, sniperBlocks: edge.chain.profile.sniperBlocks, bundle: edge.chain.profile.playbooks.bundle_dump,
      ...(edge.chain.publicRouters ? { publicRouters: edge.chain.publicRouters } : {}), nativeUsd: ctx.hypeUsd, limit });
    memo.set(coin, { key, value });
    return value;
  };

  app.get<{ Params: { address: string }; Querystring: { limit?: string } }>('/v2/coins/:address/top-traders', async (req, reply) => {
    const { address } = req.params;
    if (!isAddress(address, { strict: false })) return reply.code(400).send({ error: 'bad_request', message: 'Not an address.' });
    const limit = req.query.limit === undefined ? DEFAULT_LIMIT : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return reply.code(400).send({ error: 'bad_request', message: `Ask for 1 to ${MAX_LIMIT} traders.` });
    const coin = edge.tracker.coin(address);
    if (!coin) return reply.code(404).send({ error: 'not_found', message: `EKO follows ${edge.chain.profile.text.launches} from the last 24 hours on ${edge.chain.profile.name}; this coin is not one of them yet.` });
    const ctx = edge.ctx(), excluded = edge.chain.excluded(coin), book = positions(coin, { excluded }), ranked = rank(coin, limit);
    const usd = ctx.hypeUsd;
    return {
      version: 2, coin: coin.token, asOfBlock: ctx.head, native: edge.chain.profile.native, launchTs: coin.ts, history: book.history,
      price: book.price === null ? null : { native: Number(book.price.toPrecision(6)), usd: usd === null ? null : Number((book.price * usd).toPrecision(6)) },
      ...(book.unpriced ? { unpriced: book.unpriced } : {}), nativeUsd: usd,
      traders: ranked.traders, buyers: ranked.buyers, transferOnly: ranked.transferOnly,
    };
  });
}

export default { register } satisfies Feature;
