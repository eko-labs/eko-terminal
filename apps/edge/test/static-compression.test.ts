import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { loadChain } from '../src/chains/index.js';
import { buildServer, pickEncoding } from '../src/server.js';
import type { Edge } from '../src/service.js';

// The static block and the compression hook need only the chain's wording from the edge.
const edge = { chain: loadChain('robinhood') } as unknown as Edge;

function dists() {
  const root = mkdtempSync(join(tmpdir(), 'eko-static-'));
  const web = join(root, 'web'), landing = join(root, 'landing');
  const bundle = 'export const x = "' + 'eko '.repeat(2000) + '";\n';
  for (const dir of [join(web, 'assets'), join(web, 'fonts'), join(landing, 'assets'), join(landing, 'media')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(web, 'index.html'), `<!doctype html><title>EKO</title><!--eko:head--><p>${'terminal '.repeat(300)}</p>`);
  writeFileSync(join(web, 'assets', 'index-abc123.js'), bundle);
  writeFileSync(join(web, 'assets', 'index-abc123.js.br'), brotliCompressSync(bundle));
  writeFileSync(join(web, 'fonts', 'syne-regular.ttf'), 'font');
  writeFileSync(join(landing, 'index.html'), `<!doctype html><title>EKO</title><p>${'landing '.repeat(300)}</p>`);
  writeFileSync(join(landing, 'media', 'clip.mp4'), 'video');
  return { webDist: web, landingDist: landing };
}

describe('static serving and compression', () => {
  it('sends guessed product paths to Radar and guessed API paths to the real API', async () => {
    const app = buildServer(edge, dists());
    for (const url of ['/terminal', '/app']) {
      const res = await app.inject({ url });
      expect(res.statusCode).toBe(301);
      expect(res.headers.location).toBe('/radar');
    }
    const api = await app.inject({ url: '/api/radar' });
    expect(api.statusCode).toBe(404);
    expect(api.headers['content-type']).toMatch(/json/);
    expect(api.json().message).toContain('/v1/radar');
    expect((await app.inject({ url: '/radar' })).statusCode).toBe(200);
  });

  it('picks br, then gzip, and honours q=0', () => {
    expect(pickEncoding('gzip, deflate, br')).toBe('br');
    expect(pickEncoding('gzip')).toBe('gzip');
    expect(pickEncoding('br;q=0, gzip;q=0.8')).toBe('gzip');
    expect(pickEncoding('identity')).toBeNull();
    expect(pickEncoding(undefined)).toBeNull();
    expect(pickEncoding('*')).toBe('br');
  });

  it('serves the build\'s precompressed files, compresses HTML and JSON, and caches by kind', async () => {
    const app = buildServer(edge, dists());
    const asset = await app.inject({ url: '/assets/index-abc123.js', headers: { 'accept-encoding': 'gzip, br' } });
    expect(asset.headers['content-encoding']).toBe('br');
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(brotliDecompressSync(asset.rawPayload).toString()).toContain('export const x');

    const plain = await app.inject({ url: '/assets/index-abc123.js' });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.payload).toContain('export const x');

    const font = await app.inject({ url: '/fonts/syne-regular.ttf' });
    expect(font.headers['cache-control']).toMatch(/max-age=2592000/);
    const media = await app.inject({ url: '/site/media/clip.mp4', headers: { 'accept-encoding': 'br' } });
    expect(media.headers['cache-control']).toMatch(/max-age=2592000/);
    expect(media.headers['content-encoding']).toBeUndefined();

    const landing = await app.inject({ url: '/', headers: { 'accept-encoding': 'gzip' } });
    expect(landing.headers['content-encoding']).toBe('gzip');
    expect(landing.headers.vary).toMatch(/accept-encoding/i);
    expect(gunzipSync(landing.rawPayload).toString()).toContain('landing landing');
    const shell = await app.inject({ url: '/radar', headers: { 'accept-encoding': 'br' } });
    expect(brotliDecompressSync(shell.rawPayload).toString()).toContain('terminal terminal');

    const small = await app.inject({ url: '/v1/nothing-here', headers: { 'accept-encoding': 'br' } });
    expect(small.statusCode).toBe(404);
    expect(small.headers['content-encoding']).toBeUndefined();
    await app.close();
  });

  it('puts the public config in the terminal page, escaped, so the first render does not wait for /v1/config', async () => {
    const app = buildServer(edge, dists());
    const page = (await app.inject({ url: '/radar' })).payload;
    const json = /<script id="eko-config" type="application\/json">(.*?)<\/script>/.exec(page)?.[1];
    expect(json).toBeDefined();
    expect(json).not.toContain('<');
    expect(JSON.parse(json!)).toEqual((await app.inject({ url: '/v1/config' })).json());
  });

  it('puts the live Radar snapshot in the landing page, escaped, so first paint has no sample flash', async () => {
    const dist = dists();
    writeFileSync(join(dist.landingDist, 'index.html'), '<!doctype html><head><title>EKO</title><!--eko:head--></head><body></body>');
    const mockCoin = {
      token: '0x168661C52E5922288dFb2b3f323b6Cf90eb21e18' as const,
      symbol: 'STRAT',
      name: 'Strategy <Coin>',
      creator: '0x0000000000000000000000000000000000000001' as const,
      block: 100,
      ts: 1_795_000_000,
      supply: 1_000_000_000n * 10n ** 18n,
      trades: [],
      holders: new Map(),
      firstMinBought: new Map(),
      graduated: false,
      launchpad: 'pons' as const,
    };
    const liveEdge = {
      chain: loadChain('robinhood'),
      tracker: { coins: new Map([[mockCoin.token.toLowerCase(), mockCoin]]), head: 120n, cursor: 120n, feed: [] },
      ctx: () => ({ head: 120, nowSec: 1_795_000_100, hypeUsd: 3000, chain: loadChain('robinhood').profile }),
      assessment: () => undefined,
      cachedLevel: () => 'monitor',
      today: () => ({ assessed: 12, honeypotsRefused: 2 }),
      probes: new Map(),
    } as unknown as Edge;
    const app = buildServer(liveEdge, dist);
    try {
      const page = (await app.inject({ url: '/' })).payload;
      const json = /<script id="eko-radar" type="application\/json">(.*?)<\/script>/.exec(page)?.[1];
      expect(json).toBeDefined();
      expect(json).not.toContain('<');
      const parsed = JSON.parse(json!);
      expect(parsed.rows).toHaveLength(1);
      expect(parsed.rows[0].symbol.text).toBe('STRAT');
      expect(parsed.rows[0].name.text).toBe('Strategy Coin');
      expect(parsed.totals.evaluatedToday).toBe(12);
    } finally {
      await app.close();
      rmSync(dirname(dist.landingDist), { recursive: true, force: true });
    }
  });

  it('serves the landing documentation and whitepaper at both clean slugs and /site/*.html', async () => {
    const dist = dists();
    const pages = [
      { slug: 'docs', file: 'docs.html', title: '<title>EKO Docs</title>' },
      { slug: 'whitepaper', file: 'whitepaper.html', title: '<title>EKO Whitepaper</title>' },
    ];
    for (const { file, title } of pages) writeFileSync(join(dist.landingDist, file), title);
    const app = buildServer(edge, dist);
    try {
      for (const { slug, file, title } of pages) {
        for (const url of [`/${slug}`, `/site/${file}`]) {
          const response = await app.inject({ url });
          expect(response.statusCode).toBe(200);
          expect(response.headers['content-type']).toMatch(/^text\/html/);
          expect(response.headers['cache-control']).toBe('no-cache');
          expect(response.payload).toBe(title);
        }
        const slash = await app.inject({ url: `/${slug}/` });
        expect(slash.statusCode).toBe(301);
        expect(slash.headers.location).toBe(`/${slug}`);
      }
    } finally {
      await app.close();
      rmSync(dirname(dist.landingDist), { recursive: true, force: true });
    }
  });
});
