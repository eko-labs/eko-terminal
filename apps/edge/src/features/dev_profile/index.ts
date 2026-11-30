import { getAddress, isAddress } from 'viem';
import { limiter } from '../../accounts.js';
import type { Feature } from '../index.js';
import { devProfile, emptyProfile } from './profile.js';

/**
 * Dev profile (flag `dev_profile`): GET /v2/devs/:address, a deployer's launches as EKO recorded them, how each ended
 * (measured outcomes only), and the wallets that funded it with their own launch counts. Read-only, rate-limited per
 * client like the other public history reads.
 */
const feature: Feature = {
  register({ app, edge, store }) {
    const allow = limiter(60, 60_000);
    app.get<{ Params: { address: string } }>('/v2/devs/:address', async (req, reply) => {
      if (!allow(req.ip)) return reply.code(429).send({ error: 'rate_limited', message: 'Too many lookups. Try again in a minute.' });
      if (!isAddress(req.params.address, { strict: false })) return reply.code(400).send({ error: 'bad_request', message: 'Not an address.' });
      const address = getAddress(req.params.address);
      if (!store) return emptyProfile(address, false);
      return devProfile(store, address, edge.ctx().nowSec, (token) => edge.tracker.coin(token));
    });
  },
};
export default feature;
