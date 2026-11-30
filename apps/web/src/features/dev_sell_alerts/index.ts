import { lazy } from 'react';
import type { Feature } from '../../features';
import { IconAlert } from '../../components/icons';

/**
 * Dev sell alerts (flag `dev_sell_alerts`): an alert when a coin's dev or its insiders sell, for coins the account
 * watches or holds. A page to turn the sources on or off and read recent alerts, a Dev sells tile in the coin page's
 * glance row and a "Dev and insider sells" section in its Who's in tab.
 */
const feature: Feature = {
  routes: [{ path: '/dev-sells', title: 'Dev sells', load: () => import('./DevSells'), workspace: 'terminal', auth: 'public' }],
  nav: [{ group: 'Terminal', to: '/dev-sells', label: 'Dev sells', icon: IconAlert }],
  coin: {
    glance: { order: 30, component: lazy(() => import('./CoinSells').then(m => ({ default: m.DevSellsTile }))) },
    section: { tab: "Who's in", id: 'dev-sells', title: 'Dev and insider sells', order: 40, component: lazy(() => import('./CoinSells')) },
  },
  // Example data for mock mode only (demos and update films): never loaded on the live site.
  demo: () => import('./demo'),
};
export default feature;
