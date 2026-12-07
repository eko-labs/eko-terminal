import { describe, expect, it, vi } from 'vitest';
import { zeroAddress, type Chain } from 'viem';
import { ELYSIUM_CHAIN_ID, ROBINHOOD_CHAIN_ID } from '@eko/shared';
import {
  ChainRegistry,
  chainKeyFrom,
  chainRegistry,
  defaultChainRegistry,
  ELYSIUM_PROFILE,
  loadChain,
  PROFILES,
  ROBINHOOD_PROFILE,
  type ChainAdapter,
  type ChainProfile,
} from '../src/chains/index.js';
import { INITIALIZE_TOPIC, NATIVE_TOPIC } from '../src/chains/robinhood/events.js';

function makeMockBaseChain(id = 8453): { profile: ChainProfile; adapter: (flags: ReadonlySet<string>) => ChainAdapter } {
  const viemChain: Chain = {
    id,
    name: 'Base',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: ['https://mainnet.base.org'] } },
  };
  const profile: ChainProfile = {
    ...ROBINHOOD_PROFILE,
    key: 'base' as ChainProfile['key'],
    id: id as ChainProfile['id'],
    name: 'Base',
    native: 'ETH',
    chain: viemChain,
    publicRpc: 'https://mainnet.base.org',
    explorerUrl: 'https://basescan.org',
    explorerApi: 'https://api.basescan.org/api',
    outcomeVersion: 'base-1',
    mcp: { name: 'eko-base', title: 'EKO (Base)' },
    launchpads: [{ id: 'clanker', name: 'Clanker' }],
  };
  const adapter = (_flags: ReadonlySet<string>): ChainAdapter => ({
    profile,
    multicall3: zeroAddress,
    queries: [],
    swapManagers: [],
    isLaunch: () => false,
    apply: () => undefined,
    countsSwap: () => false,
    graduatesOnTrade: () => false,
    excluded: () => [],
    probe: async () => { throw new Error('mock probe'); },
    facts: () => { throw new Error('mock facts'); },
    trade: {
      routers: [],
      spenders: [],
      permit2: zeroAddress,
      route: () => { throw new Error('mock route'); },
      quote: async () => { throw new Error('mock quote'); },
      build: () => { throw new Error('mock build'); },
      approvals: () => [],
      fill: () => null,
    },
    historian: {
      launches: { address: zeroAddress, topic0: '0x0000000000000000000000000000000000000000000000000000000000000000' },
      swaps: { address: zeroAddress, topic0: '0x0000000000000000000000000000000000000000000000000000000000000000' },
      replayLogs: async () => [],
    },
    price: () => ({ get: async () => 3000, peek: () => 3000 }) as unknown as ReturnType<ChainAdapter['price']>,
  });
  return { profile, adapter };
}

describe('ChainRegistry', () => {
  it('pre-populates elysium and robinhood with backwards-compatible resolution and profiles', () => {
    expect(chainRegistry.keys()).toEqual(['elysium', 'robinhood']);
    expect(chainRegistry.has('elysium')).toBe(true);
    expect(chainRegistry.has('robinhood')).toBe(true);
    expect(chainRegistry.has('base')).toBe(false);

    expect(chainRegistry.profile('elysium')).toBe(ELYSIUM_PROFILE);
    expect(chainRegistry.profile('robinhood')).toBe(ROBINHOOD_PROFILE);
    expect(PROFILES).toEqual({ elysium: ELYSIUM_PROFILE, robinhood: ROBINHOOD_PROFILE });
    expect(chainRegistry.profiles()).toEqual({ elysium: ELYSIUM_PROFILE, robinhood: ROBINHOOD_PROFILE });

    expect(chainRegistry.resolveKey(undefined)).toBe('elysium');
    expect(chainRegistry.resolveKey('')).toBe('elysium');
    expect(chainRegistry.resolveKey('  elysium  ')).toBe('elysium');
    expect(chainRegistry.resolveKey('robinhood')).toBe('robinhood');
    expect(chainRegistry.resolveKey(undefined, 'robinhood')).toBe('robinhood');

    expect(chainKeyFrom(undefined)).toBe('elysium');
    expect(chainKeyFrom(' robinhood ')).toBe('robinhood');
    expect(loadChain('elysium').profile.id).toBe(ELYSIUM_CHAIN_ID);
    expect(loadChain('robinhood').profile.id).toBe(ROBINHOOD_CHAIN_ID);
  });

  it('refuses typos and unknown chains explicitly instead of falling back', () => {
    const reg = defaultChainRegistry();
    for (const bad of ['Robinhood', 'elysium2', 'rhc', '4663', 'base', 'elysium,robinhood']) {
      expect(() => reg.resolveKey(bad)).toThrow(/EKO_CHAIN must be one of elysium, robinhood/);
      expect(() => chainKeyFrom(bad)).toThrow(/EKO_CHAIN must be one of elysium, robinhood/);
      expect(() => reg.profile(bad)).toThrow(/Unknown chain/);
      expect(() => reg.load(bad)).toThrow(/Unknown chain/);
    }
    expect(() => reg.resolveKey(undefined, 'missing')).toThrow(/Default chain "missing" is not registered/);
    expect(() => new ChainRegistry().resolveKey(undefined)).toThrow(/No chains are registered/);
  });

  it('registers a mock 3rd EVM chain (Base 8453) cleanly without modifying core files', () => {
    const reg = defaultChainRegistry();
    const { profile, adapter } = makeMockBaseChain(8453);
    const factory = vi.fn((flags: ReadonlySet<string>) => adapter(flags));

    expect(reg.register({ key: 'base', profile, create: factory })).toBe(reg);

    expect(reg.has('base')).toBe(true);
    expect(reg.keys()).toEqual(['elysium', 'robinhood', 'base']);
    expect(reg.profile('base')).toBe(profile);
    expect(reg.profiles().base).toBe(profile);
    expect(reg.resolveKey(' base ')).toBe('base');
    expect(reg.resolveKey(undefined, 'base')).toBe('base');
    expect(() => reg.resolveKey('bsae')).toThrow(/EKO_CHAIN must be one of elysium, robinhood, base/);

    const loaded = reg.load('base');
    expect(loaded.profile).toBe(profile);
    expect(loaded.profile.id).toBe(8453);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]![0]).toBeInstanceOf(Set);
    expect(factory.mock.calls[0]![0].size).toBe(0);

    // Isolated instance does not leak into the global singleton.
    expect(chainRegistry.has('base')).toBe(false);
  });

  it('enforces duplicate-key protection unless { replace: true } is passed', () => {
    const reg = defaultChainRegistry();
    const { profile, adapter } = makeMockBaseChain(8453);
    reg.register({ key: 'base', profile, create: adapter });

    expect(() => reg.register({ key: 'base', profile, create: adapter })).toThrow(/already registered/);

    const replacement = makeMockBaseChain(8453);
    replacement.profile.name = 'Base Mainnet';
    reg.register({ key: 'base', profile: replacement.profile, create: replacement.adapter }, { replace: true });
    expect(reg.profile('base').name).toBe('Base Mainnet');
    expect(reg.load('base').profile.name).toBe('Base Mainnet');
  });

  it('validates key format, profile.key match, and positive integer chain id', () => {
    const reg = new ChainRegistry();
    const { profile, adapter } = makeMockBaseChain(8453);

    for (const badKey of ['', 'a', 'Base', '9base', 'bad key', 'a'.repeat(26), 'elysium,base']) {
      const badProfile = { ...profile, key: badKey as ChainProfile['key'] };
      expect(() => reg.register({ key: badKey, profile: badProfile, create: adapter })).toThrow(/Invalid chain key/);
    }

    expect(() =>
      reg.register({
        key: 'hyperevm',
        profile, // profile.key is 'base'
        create: adapter,
      }),
    ).toThrow(/does not match registration key/);

    for (const badId of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badProfile = { ...profile, id: badId as ChainProfile['id'] };
      expect(() => reg.register({ key: 'base', profile: badProfile, create: adapter })).toThrow(/positive integer chain id/);
    }
  });

  it('forwards feature flags (including more_launchpads on Robinhood) to the adapter factory', () => {
    const reg = defaultChainRegistry();
    const { profile, adapter } = makeMockBaseChain(8453);
    const seenFlags: string[][] = [];
    reg.register({
      key: 'base',
      profile,
      create: (flags) => {
        seenFlags.push([...flags]);
        return adapter(flags);
      },
    });

    const flags = new Set(['more_launchpads', 'custom_flag']);
    reg.load('base', flags);
    expect(seenFlags).toEqual([['more_launchpads', 'custom_flag']]);

    // Verify Robinhood's built-in factory honours `more_launchpads` via both registry.load and loadChain.
    const defaultRh = reg.load('robinhood');
    const expandedRh = reg.load('robinhood', new Set(['more_launchpads']));
    expect(defaultRh.queries[1]!.topics).toEqual([INITIALIZE_TOPIC, null, NATIVE_TOPIC]);
    expect(defaultRh.quotedTrade).toBeUndefined();
    expect(expandedRh.queries[1]!.topics).toEqual([INITIALIZE_TOPIC]);
    expect(expandedRh.quotedTrade).toBeTypeOf('function');
    expect(loadChain('robinhood', new Set(['more_launchpads'])).queries[1]!.topics).toEqual([INITIALIZE_TOPIC]);
  });
});
