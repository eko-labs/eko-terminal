import { loadElysiumRegistry } from '@eko/chain';
import { elysiumChain } from './elysium/index.js';
import { ELYSIUM_PROFILE, ROBINHOOD_PROFILE } from './profiles.js';
import { robinhoodChain } from './robinhood/index.js';
import type { ChainAdapter, ChainProfile } from './types.js';

/** Valid chain key: lowercase slug starting with a letter, 2–25 chars (`[a-z0-9_-]`). */
export const CHAIN_KEY_PATTERN = /^[a-z][a-z0-9_-]{1,24}$/;

export interface ChainRegistration {
  key: string;
  profile: ChainProfile;
  create: (flags: ReadonlySet<string>) => ChainAdapter;
}

export interface RegisterOptions {
  /** Allow overwriting an existing registration with the same key. Defaults to false. */
  replace?: boolean;
}

/**
 * Typed adapter registry decoupling chain discovery, env resolution, and adapter instantiation
 * from hardcoded `if/else` branches. Adding a new EVM chain only requires registering its
 * profile and factory here (or on a custom instance) without editing server, MCP, or trade code.
 */
export class ChainRegistry {
  private readonly entries = new Map<string, ChainRegistration>();

  register(reg: ChainRegistration, options?: RegisterOptions): this {
    if (!CHAIN_KEY_PATTERN.test(reg.key)) {
      throw new Error(`Invalid chain key "${reg.key}": must match ${CHAIN_KEY_PATTERN.source}.`);
    }
    if (this.entries.has(reg.key) && !options?.replace) {
      throw new Error(`Chain "${reg.key}" is already registered. Pass { replace: true } to overwrite.`);
    }
    if (reg.profile.key !== reg.key) {
      throw new Error(`Chain profile key "${reg.profile.key}" does not match registration key "${reg.key}".`);
    }
    if (!Number.isInteger(reg.profile.id) || reg.profile.id <= 0) {
      throw new Error(`Chain "${reg.key}" must declare a positive integer chain id; got ${String(reg.profile.id)}.`);
    }
    this.entries.set(reg.key, reg);
    return this;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  profile(key: string): ChainProfile {
    const entry = this.entries.get(key);
    if (!entry) {
      const valid = this.keys().join(', ') || '(none)';
      throw new Error(`Unknown chain "${key}"; registered chains: ${valid}.`);
    }
    return entry.profile;
  }

  profiles(): Record<string, ChainProfile> {
    const out: Record<string, ChainProfile> = {};
    for (const [key, entry] of this.entries) out[key] = entry.profile;
    return out;
  }

  /**
   * Resolve a chain key (e.g. from `EKO_CHAIN`). Trims whitespace, defaults to `defaultKey`
   * (or the first registered chain if omitted) when unset/blank, and throws an explicit error
   * listing all registered keys on any unknown value — never silently falling back.
   */
  resolveKey(value: string | undefined, defaultKey?: string): string {
    if (!this.entries.size) {
      throw new Error('No chains are registered in ChainRegistry.');
    }
    const trimmed = (value ?? '').trim();
    if (!trimmed) {
      const fallback = defaultKey ?? this.keys()[0]!;
      if (this.entries.has(fallback)) return fallback;
      throw new Error(`Default chain "${fallback}" is not registered; expected one of ${this.keys().join(', ')}.`);
    }
    if (this.entries.has(trimmed)) return trimmed;
    throw new Error(`EKO_CHAIN must be one of ${this.keys().join(', ')}; got "${trimmed.slice(0, 40)}".`);
  }

  load(key: string, flags: ReadonlySet<string> = new Set()): ChainAdapter {
    const entry = this.entries.get(key);
    if (!entry) {
      const valid = this.keys().join(', ') || '(none)';
      throw new Error(`Unknown chain "${key}"; registered chains: ${valid}.`);
    }
    return entry.create(flags);
  }
}

/** Build a fresh ChainRegistry pre-populated with EKO's built-in chains (`elysium`, `robinhood`). */
export function defaultChainRegistry(): ChainRegistry {
  return new ChainRegistry()
    .register({
      key: 'elysium',
      profile: ELYSIUM_PROFILE,
      create: () => elysiumChain(loadElysiumRegistry()),
    })
    .register({
      key: 'robinhood',
      profile: ROBINHOOD_PROFILE,
      create: (flags) => robinhoodChain(undefined, { moreLaunchpads: flags.has('more_launchpads') }),
    });
}

/** Default process-wide chain registry used by `chainKeyFrom`, `loadChain`, and `PROFILES`. */
export const chainRegistry: ChainRegistry = defaultChainRegistry();
