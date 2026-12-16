import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoinCardSchema, CoinSummarySchema, PairRowSchema, RadarRowSchema } from '@eko/shared';
import { zeroAddress, type Address } from 'viem';
import { TokenImageCache, sanitizeSocial, sanitizeWebsite } from '../src/token-images.js';
import { buildServer } from '../src/server.js';
import { loadChain } from '../src/chains/index.js';
import { Tracker, type CoinState, type Rpc } from '../src/tracker.js';
import { Edge } from '../src/service.js';
import { coinCard, pairRow, radarRow } from '../src/views.js';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const token = address(171), other = address(172);
const image = 'https://cdn.dexscreener.com/cms/images/token.png';
const pair = (a = token, url: unknown = image) => ({ chainId: 'robinhood', baseToken: { address: a }, info: { imageUrl: url } });
const response = (data: unknown) => new Response(JSON.stringify(data));
afterEach(() => { vi.useRealTimers(); });

describe('TokenImageCache', () => {
  it('fetches at most 30 unique valid addresses per batch, serially; reads never fetch', async () => {
    let release!: (r: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => new Promise(r => { release = r; }))
      .mockResolvedValue(response([]));
    const cache = new TokenImageCache(4663, { fetch, now: () => 0 });
    const addresses = Array.from({ length: 61 }, (_, i) => address(i + 1));
    const pending = cache.refresh([...addresses, addresses[0].toUpperCase(), 'bad/address']);
    expect(cache.get(addresses[0])).toBeUndefined();
    await cache.refresh([other]);
    expect(fetch).toHaveBeenCalledTimes(1);
    release(response([pair(addresses[0])]));
    await pending;
    expect(fetch.mock.calls.map(([url]) => String(url).split('/').at(-1)!.split(',').length)).toEqual([30, 30, 1]);
    expect(fetch.mock.calls[0][0]).toBe(`https://api.dexscreener.com/tokens/v1/robinhood/${addresses.slice(0, 30).join(',')}`);
    expect(cache.get(addresses[0].toUpperCase())).toBe(image);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('rechecks misses after ten minutes and hits after one hour, including newly uploaded images', async () => {
    let now = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(response([pair()]))
      .mockResolvedValueOnce(response([pair(other)]))
      .mockResolvedValueOnce(response([pair(token, `${image}?v=2`)]));
    const cache = new TokenImageCache(4663, { fetch, now: () => now });
    await cache.refresh([token, other]);
    now = 599_999; await cache.refresh([token, other]);
    expect(fetch).toHaveBeenCalledTimes(1);
    now = 600_000; await cache.refresh([token, other]);
    expect(fetch.mock.calls[1][0]).toBe(`https://api.dexscreener.com/tokens/v1/robinhood/${other}`);
    expect(cache.get(other)).toBe(image);
    now = 3_599_999; await cache.refresh([token, other]);
    expect(fetch).toHaveBeenCalledTimes(2);
    now = 3_600_000; await cache.refresh([token, other]);
    expect(cache.get(token)).toBe(`${image}?v=2`);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    'http://cdn.dexscreener.com/a.png', 'https://tracker.example/a.png',
    'https://cdn.dexscreener.com.evil.example/a.png', 'https://cdn.dexscreener.com@evil.example/a.png',
    'https://evil.example/?url=https://cdn.dexscreener.com/a.png', '//cdn.dexscreener.com/a.png',
    'javascript:alert(1)', 'data:image/png;base64,AA==', 'not a URL', null, 1,
    'https://demo-account' + '@cdn.dexscreener.com/a.png', 'https://cdn.dexscreener.com:8443/a.png',
  ])('rejects untrusted artwork: %s', async url => {
    const cache = new TokenImageCache(4663, { fetch: vi.fn().mockResolvedValue(response([pair(token, url)])) });
    await cache.refresh([token]);
    expect(cache.get(token)).toBeUndefined();
  });

  it('accepts parsed CDN URLs and ignores wrong-chain, quote-token, unsolicited and malformed records', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response([
      null, {}, { ...pair(), chainId: 'ethereum' },
      { ...pair(other), quoteToken: { address: token } },
      pair(token, 'https://tracker.example/a.png'), pair(token, 'https://CDN.DEXSCREENER.COM:443/cms/a.png'),
    ]));
    const cache = new TokenImageCache(4663, { fetch });
    await cache.refresh([token]);
    expect(cache.get(token)).toBe('https://cdn.dexscreener.com/cms/a.png');
    expect(cache.get(other)).toBeUndefined();
    const quoteOnly = new TokenImageCache(4663, { fetch: vi.fn().mockResolvedValue(response([{ ...pair(other), quoteToken: { address: token } }])) });
    await quoteOnly.refresh([token]);
    expect(quoteOnly.get(token)).toBeUndefined();
  });

  it('silently backs off on HTTP, malformed JSON and network failures while keeping a cached hit', async () => {
    let now = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(response([pair()]))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('not JSON'))
      .mockResolvedValueOnce(response({ unexpected: true }))
      .mockResolvedValueOnce(response([]));
    const cache = new TokenImageCache(4663, { fetch, now: () => now });
    await cache.refresh([token]); now = 3_600_000;
    for (let i = 0; i < 4; i++) {
      await expect(cache.refresh([token])).resolves.toBeUndefined();
      expect(cache.get(token)).toBe(image);
      await cache.refresh([token]);
      expect(fetch).toHaveBeenCalledTimes(i + 2);
      now += 600_000;
    }
    await cache.refresh([token]);
    expect(cache.get(token)).toBeUndefined();
  });

  it('aborts after five seconds, releases its fetch slot and backs off', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })).mockResolvedValue(response([pair()]));
    const cache = new TokenImageCache(4663, { fetch, now: Date.now });
    const pending = cache.refresh([token]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await pending;
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await cache.refresh([token]); expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000); await cache.refresh([token]);
    expect(cache.get(token)).toBe(image);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tracks newly active coins on its timer and stops both the timer and an in-flight batch', async () => {
    vi.useFakeTimers();
    let active = [token];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(response([pair()]))
      .mockImplementation((_url, options) => new Promise((_resolve, reject) => {
        options!.signal!.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
      }));
    const cache = new TokenImageCache(4663, { fetch, now: Date.now });
    cache.start(() => active); cache.start(() => active);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.get(token)).toBe(image);
    active = [other]; await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    cache.stop();
    expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does nothing on chains without a slug, including no timer or address enumeration', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(), addresses = vi.fn(() => [token]);
    const cache = new TokenImageCache(99901, { fetch });
    cache.start(addresses); await cache.refresh([token]);
    expect(fetch).not.toHaveBeenCalled(); expect(addresses).not.toHaveBeenCalled();
    expect(cache.get(token)).toBeUndefined(); expect(vi.getTimerCount()).toBe(0);
    cache.stop();
  });
});

describe('image contracts and edge views', () => {
  it('keeps artwork optional and validates URL syntax in both shared schemas', () => {
    for (const schema of [CoinSummarySchema.shape.imageUrl, CoinCardSchema.shape.identity.shape.imageUrl]) {
      expect(schema.parse(undefined)).toBeUndefined(); expect(schema.parse(image)).toBe(image);
      expect(schema.safeParse('bad URL').success).toBe(false);
    }
  });

  it('carries the cached image through Edge context to Radar, Pairs and Coin, omitting misses', async () => {
    const chain = loadChain('robinhood', new Set());
    const rpc: Rpc = { request: vi.fn().mockRejectedValue(new Error('no RPC expected')) };
    const tracker = new Tracker(rpc, chain);
    const c: CoinState = { token, creator: zeroAddress, quote: zeroAddress, poolId: `0x${'1'.repeat(64)}`,
      launchpad: 'pangea', launcher: zeroAddress, manager: zeroAddress, key: null, flipped: false, supplyFromMints: false,
      supply: 10n ** 24n, configId: 0n, firstBuyIn: 0n, firstBuyOut: 0n, feeRecipient: zeroAddress, feeLocked: false,
      block: 1, ts: 1, tx: `0x${'2'.repeat(64)}`, trades: [], flows: [], netHype: 0, sqrtPriceX96: null,
      graduated: true, name: 'Sample token', symbol: 'TKN' };
    const cache = new TokenImageCache(4663, { fetch: vi.fn().mockResolvedValue(response([pair()])) });
    const edge = new Edge(tracker, rpc, chain, chain.price(rpc), { imageOf: a => cache.get(a) });
    const rows = () => [RadarRowSchema.parse(radarRow(c, undefined, edge.ctx(), 1)), PairRowSchema.parse(pairRow(c, undefined, edge.ctx()))];
    expect(rows().every(r => !('imageUrl' in r))).toBe(true);
    expect(coinCard(c, undefined, edge.ctx()).identity).not.toHaveProperty('imageUrl');
    await cache.refresh([token]);
    expect(rows().map(r => r.imageUrl)).toEqual([image, image]);
    expect(CoinCardSchema.parse(coinCard(c, undefined, edge.ctx())).identity.imageUrl).toBe(image);
    expect(new Edge(tracker, rpc, chain, chain.price(rpc)).ctx().imageOf).toBeUndefined();
    expect(rpc.request).not.toHaveBeenCalled();
  });
});

describe('TokenImageCache socials & /v1/coins/:address/socials', () => {
  it('extracts and sanitizes websites, socials, and headerUrl from the same DexScreener batch response', async () => {
    const header = 'https://cdn.dexscreener.com/cms/images/header.png';
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response([{
      chainId: 'robinhood',
      baseToken: { address: token },
      info: {
        imageUrl: image,
        header,
        websites: [
          { label: 'Docs', url: 'https://docs.example.org/guide' },
          { label: 'Bad', url: 'http://insecure.example.org' },
          { label: 'Local', url: 'https://127.0.0.1/admin' },
          { label: 'Evil', url: 'javascript:alert(1)' },
        ],
        socials: [
          { type: 'telegram', url: 'https://t.me/sample_group' },
          { type: 'twitter', url: 'https://x.com/sample_project' },
          { type: 'twitter', url: 'https://x.com/duplicate_ignored' },
          { type: 'discord', url: 'https://discord.gg.evil.example/fake' },
          { type: 'tiktok', url: 'https://www.tiktok.com/' },
        ],
      },
    }]));
    const cache = new TokenImageCache(4663, { fetch, now: () => 0 });
    await cache.refresh([token]);
    expect(cache.get(token)).toBe(image);
    expect(cache.getSocials(token)).toEqual({
      websites: [{ label: 'Docs', url: 'https://docs.example.org/guide' }],
      socials: [
        { type: 'twitter', url: 'https://x.com/sample_project' },
        { type: 'telegram', url: 'https://t.me/sample_group' },
      ],
      headerUrl: header,
    });
    // Reading cached socials via lookupSocials makes zero extra fetches.
    const fromLookup = await cache.lookupSocials(token);
    expect(fromLookup.socials).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects untrusted social hosts, credentials, custom ports, private hosts, and bare roots', () => {
    for (const bad of [
      { type: 'twitter', url: 'http://x.com/demo' },
      { type: 'twitter', url: 'https://x.com.evil.example/demo' },
      { type: 'twitter', url: 'https://demo-account' + '@x.com/demo' },
      { type: 'twitter', url: 'https://x.com:8443/demo' },
      { type: 'twitter', url: 'https://x.com/' },
      { type: 'telegram', url: 'https://evil.example/t.me/demo' },
      { type: 'unknown', url: 'https://x.com/demo' },
      { type: 'twitter', url: 'javascript:alert(1)' },
    ]) expect(sanitizeSocial(bad)).toBeNull();

    for (const bad of [
      { label: 'Site', url: 'http://example.org' },
      { label: 'Site', url: 'https://localhost/app' },
      { label: 'Site', url: 'https://192.168.1.1/' },
      { label: 'Site', url: 'https://app.internal/' },
      { label: 'Site', url: 'https://demo-account' + '@example.org/' },
      { label: 'Site', url: 'https://example.org:8443/' },
      { label: 'Site', url: 'https://example.org/\nfoo' },
    ]) expect(sanitizeWebsite(bad)).toBeNull();

    expect(sanitizeSocial({ type: 'x', url: 'https://x.com/sample_coin' })).toEqual({ type: 'twitter', url: 'https://x.com/sample_coin' });
    expect(sanitizeWebsite({ label: '  Docs\tMain  ', url: 'https://docs.example.org/' })).toEqual({ label: 'Docs Main', url: 'https://docs.example.org/' });
  });

  it('coalesces concurrent on-demand lookups and does nothing on chains without a DexScreener slug', async () => {
    let release!: (r: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(() => new Promise(r => { release = r; }));
    const cache = new TokenImageCache(4663, { fetch, now: () => 0 });
    const a = cache.lookupSocials(token);
    const b = cache.lookupSocials(token.toUpperCase());
    release(response([{ chainId: 'robinhood', baseToken: { address: token }, info: { socials: [{ type: 'twitter', url: 'https://x.com/demo_coin' }] } }]));
    const [ra, rb] = await Promise.all([a, b]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(ra.socials).toEqual([{ type: 'twitter', url: 'https://x.com/demo_coin' }]);
    expect(rb.socials).toEqual(ra.socials);

    const elysiumFetch = vi.fn();
    const elysium = new TokenImageCache(99901, { fetch: elysiumFetch });
    expect(await elysium.lookupSocials(token)).toEqual({ websites: [], socials: [] });
    expect(elysiumFetch).not.toHaveBeenCalled();
  });

  it('serves GET /v1/coins/:address/socials with validation, caching header, and rate limiting', async () => {
    const chain = loadChain('robinhood', new Set());
    const rpc: Rpc = { request: vi.fn().mockRejectedValue(new Error('no RPC expected')) };
    const tracker = new Tracker(rpc, chain);
    const edge = new Edge(tracker, rpc, chain, chain.price(rpc));
    const lookup = vi.fn().mockResolvedValue({
      websites: [{ label: 'Website', url: 'https://example.org/' }],
      socials: [{ type: 'twitter', url: 'https://x.com/demo_coin' }],
    });
    const app = buildServer(edge, { tokenSocials: lookup });
    try {
      const bad = await app.inject({ method: 'GET', url: '/v1/coins/not-an-address/socials' });
      expect(bad.statusCode).toBe(400);

      const ok = await app.inject({ method: 'GET', url: `/v1/coins/${token}/socials` });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['cache-control']).toBe('public, max-age=60');
      expect(ok.json()).toEqual({
        address: token.toLowerCase(),
        source: 'dexscreener',
        websites: [{ label: 'Website', url: 'https://example.org/' }],
        socials: [{ type: 'twitter', url: 'https://x.com/demo_coin' }],
      });
      expect(lookup).toHaveBeenCalledWith(token.toLowerCase());
    } finally {
      await app.close();
    }
  });
});
