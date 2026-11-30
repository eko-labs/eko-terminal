import { lazy } from 'react';
import type { Feature } from '../../features';

/** Wallet tags on the chart (flag `wallet_tags`): coin-page slots only, loaded when the flag is on and a coin opens. */
const slots = () => import('./slots');
const feature: Feature = {
  coin: {
    chartOverlay: lazy(() => slots().then(m => ({ default: m.TagLayer }))),
    chartKey: lazy(() => slots().then(m => ({ default: m.TagKey }))),
    wallet: lazy(() => slots().then(m => ({ default: m.WalletTagBadges }))),
  },
};
export default feature;
