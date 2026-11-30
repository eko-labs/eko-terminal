import { lazy } from 'react';
import type { Feature } from '../../features';

/** Exit check (flag `exit_check`): a coin-page slot under the chart, loaded when the flag is on and a coin opens. */
const feature: Feature = {
  coin: { tool: { label: 'Check a sell', order: 10, panel: lazy(() => import('./ExitCheck')) } },
  // Example data for mock mode only (demos and update films): never loaded on the live site.
  demo: () => import('./demo'),
};
export default feature;
