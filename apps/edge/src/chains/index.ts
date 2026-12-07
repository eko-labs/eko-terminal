import type { ChainKey } from '@eko/shared';
import { chainRegistry } from './registry.js';
import type { ChainAdapter, ChainProfile } from './types.js';

export type { ChainAdapter, ChainProfile } from './types.js';
export { ELYSIUM_PROFILE, ROBINHOOD_PROFILE } from './profiles.js';
export {
  ChainRegistry,
  chainRegistry,
  defaultChainRegistry,
  CHAIN_KEY_PATTERN,
  type ChainRegistration,
  type RegisterOptions,
} from './registry.js';

export const PROFILES: Record<ChainKey, ChainProfile> = chainRegistry.profiles() as Record<ChainKey, ChainProfile>;

/**
 * The deployment's chain from EKO_CHAIN: "elysium" (the default, unset or blank) or "robinhood". Anything else stops
 * the edge at start-up: a typo must never quietly serve the other chain.
 */
export function chainKeyFrom(value: string | undefined): ChainKey {
  return chainRegistry.resolveKey(value, 'elysium') as ChainKey;
}

/** The adapter for a chain, with its registry loaded. `flags` are the features on (EKO_FLAGS): a chain's adapter may read
 *  the ones that change what it follows (more_launchpads on Robinhood Chain). */
export function loadChain(key: ChainKey, flags: ReadonlySet<string> = new Set()): ChainAdapter {
  return chainRegistry.load(key, flags);
}
