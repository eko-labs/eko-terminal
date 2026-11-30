import { getAddress, isAddress, type Address } from 'viem';
import { limiter } from '../../accounts.js';
import type { Feature } from '../index.js';
import { deployerOf, emptyLinked, linkedDevs, type LinkedDevs } from './linked.js';

/**
 * Linked devs (flag `linked_devs`): the other deployers tied to a dev by funding, and how their coins ended.
 * - GET /v2/linked-devs/:address: for a dev (any wallet).
 * - GET /v2/coins/:address/linked-devs: for a coin's deployer (the coin page's panel).
 * Read-only from the history store; without one (HISTORY_DB=off) the answer is empty with `available: false`. When the
 * dev's funder is not traced yet and the dev launched a coin EKO knows, the request queues a trace in the funder
 * tracer's lookup lane (capped, behind live work), so a later look can link it. Answers are cached briefly per dev and
 * rate-limited per client like the other public history reads.
 */
export const CACHE_MS = 60_000;
/** An answer still waiting on the dev's funder is kept only briefly, so the trace shows up soon after it lands. */
export const PENDING_CACHE_MS = 15_000;
const CACHE_MAX = 2_000;

const feature: Feature = {
  register({ app, edge, store, funders }) {
    const allow = limiter(60, 60_000);
    const cache = new Map<string, { at: number; body: LinkedDevs }>();
    const nowMs = () => edge.ctx().nowSec * 1000;

    const answer = (dev: Address): LinkedDevs => {
      const nowSec = edge.ctx().nowSec;
      if (!store) return emptyLinked(dev, null, false, nowSec);
      const key = dev.toLowerCase(), hit = cache.get(key);
      if (hit && nowMs() - hit.at < (hit.body.funding.status === 'pending' ? PENDING_CACHE_MS : CACHE_MS)) return hit.body;
      const body = linkedDevs(store, dev, nowSec);
      // Only a wallet that launched a coin EKO knows is worth tracing (as on the deployer page).
      if (body.funding.status === 'pending' && body.devLaunches > 0 && funders) { funders.want([dev], 'lookup'); body.funding.queued = true; }
      if (cache.size >= CACHE_MAX) for (const [k, v] of cache) if (nowMs() - v.at >= CACHE_MS || cache.size >= CACHE_MAX) cache.delete(k); else break;
      cache.set(key, { at: nowMs(), body });
      return body;
    };

    app.get<{ Params: { address: string } }>('/v2/linked-devs/:address', async (req, reply) => {
      if (!allow(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many lookups. Try again in a minute.' });
      if (!isAddress(req.params.address, { strict: false })) return reply.code(400).send({ error: 'bad_request', message: 'Not an address.' });
      return answer(getAddress(req.params.address));
    });

    app.get<{ Params: { address: string } }>('/v2/coins/:address/linked-devs', async (req, reply) => {
      if (!allow(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many lookups. Try again in a minute.' });
      if (!isAddress(req.params.address, { strict: false })) return reply.code(400).send({ error: 'bad_request', message: 'Not an address.' });
      const coin = getAddress(req.params.address), dev = deployerOf(store, coin, edge.tracker.coin(coin)?.creator);
      if (!dev) return emptyLinked(null, coin, !!store, edge.ctx().nowSec);
      return { ...answer(dev), coin };
    });
  },
};
export default feature;
