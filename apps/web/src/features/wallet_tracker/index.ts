import { lazy } from 'react';
import type { Feature } from '../../features';
import { IconEye } from '../../components/icons';

const WalletTrackButton = lazy(() => import('./WalletTrackButton'));

/** Wallet tracker: follow wallets by address and see what they buy and sell on the coins EKO follows. */
const feature: Feature = {
  routes: [{ path: '/wallets', title: 'Tracked wallets', load: () => import('./TrackedWallets'), workspace: 'terminal', auth: 'public' }],
  nav: [{ group: 'Terminal', to: '/wallets', label: 'Tracked wallets', icon: IconEye }],
  coin: {
    wallet: WalletTrackButton,
  },
  // Example data for mock mode only (demos and update films): never loaded on the live site.
  demo: () => import('./demo'),
};
export default feature;
