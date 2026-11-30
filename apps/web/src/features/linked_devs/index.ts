import { lazy } from 'react';
import type { Feature } from '../../features';

/**
 * Linked devs (flag `linked_devs`): the other deployers tied to a dev by funding, and how their coins ended. A section
 * in the coin page's Who's in tab for the open coin's deployer, and /linked/<address> for the full view.
 */
const feature: Feature = {
  routes: [{ path: '/linked/:address', title: 'Linked devs', workspace: 'terminal', auth: 'public', load: () => import('./LinkedDevs') }],
  coin: { section: { tab: "Who's in", id: 'linked-devs', title: 'Linked devs', order: 60, component: lazy(() => import('./Panel').then(m => ({ default: m.LinkedDevsPanel }))) } },
  // Example data for mock mode only (demos and update films): never loaded on the live site.
  demo: () => import('./demo'),
};
export default feature;
