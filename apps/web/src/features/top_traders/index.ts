import { lazy } from 'react';
import type { Feature } from '../../features';

/** Top traders (flag `top_traders`): a section in the coin page's "Who's in" tab, loaded when the flag is on and it opens. */
const feature: Feature = {
  coin: { section: { tab: "Who's in", id: 'top-traders', title: 'Top traders', order: 30, component: lazy(() => import('./TopTraders')) } },
  // Example data for mock mode only (demos and update films): never loaded on the live site.
  demo: () => import('./demo'),
};
export default feature;
