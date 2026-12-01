import type { CoinState } from './tracker.js';

/** Adjacent native/USD price buckets differ by about 2%. Missing prices have their own key. */
export const usdBucket = (price: number | null) => price !== null && price > 0 ? Math.round(Math.log(price) * 50) : null;

/** The last transaction still changes when the tracker trims a full trade or transfer history. */
export const activityKey = (c: CoinState) =>
  `${c.trades.length}:${c.trades.at(-1)?.tx ?? ''}:${c.flows.length}:${c.flows.at(-1)?.tx ?? ''}`;
