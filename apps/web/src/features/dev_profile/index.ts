import type { Feature } from '../../features';

/**
 * Dev profile (flag `dev_profile`): /dev/<address>, a deployer's launches and how they ended, and the wallets that funded
 * it. While the flag is on, the coin page's deployer line and the radar inspector link here (featureLink 'deployer').
 */
const feature: Feature = {
  routes: [{ path: '/dev/:address', title: 'Dev profile', workspace: 'terminal', load: () => import('./DevProfile') }],
  links: { deployer: (address) => `/dev/${address}` },
  // Demo data for mock mode (VITE_MOCKS=1), loaded only there.
  mocks: () => import('./mocks'),
};
export default feature;
