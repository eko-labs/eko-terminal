import { storageOk } from './storage-guard.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import fastifyStatic from '@fastify/static';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
import { isAddress, type Address } from 'viem';
import { buildSellCheckReplay } from '@eko/chain';
import type { ErrorCode, Flow, PairRow, RadarRow, ScanResult } from '@eko/shared';
import { barsFromTrades, MAX_BARS, TIMEFRAMES, type Bar, type Timeframe } from './market.js';
import { activityKey, usdBucket } from './memo.js';
import type { Edge } from './service.js';
import type { CoinState, Rpc } from './tracker.js';
import { coinCard, coinSummary, feedItem, flowView, pairColumn, pairRow, pendingVerdict, progressBps, publicConfig, radarRow, unitScale } from './views.js';
import type { HistoryStore } from './history.js';
import type { LoadedFeature, RowExtras } from './features/index.js';
import type { AlertInbox } from './alerts.js';
import type { Historian } from './historian.js';
import type { FunderTracer } from './funders.js';
import { countLiveDanger, countLiveHoneypots, registerMemoryRoutes } from './memory-routes.js';
import { limiter, registerAccountRoutes, type AccountStore } from './accounts.js';
import { budgetedRpc, registerTradeRoutes, type Trading } from './trade.js';
import { AgentStore, registerAgentRoutes } from './agents.js';
import { COINS_POOL, registerMcp } from './mcp.js';
import { WatchStream } from './watch.js';
import { accountPush, AgentActivityLog } from './agent-activity.js';
import type { Approval } from '@eko/shared';
import type { BuildInfo } from './build.js';
import { RelayBusy, relayFromRpc, type RelayClient } from './relay.js';
import { registerSecurityTxt } from './security-txt.js';
import { rankCoins } from './rank.js';
import { positions as positionsOf } from './positions.js';
import { holderQuality, type HolderQuality } from './holder-quality.js';
import { DEFAULT_WINDOW_MIN, MAX_WINDOW_MIN, MIN_WINDOW_MIN, preCallReport, type PreCallReport } from './precall.js';
import type { TokenSocials } from './token-images.js';

const fail = (reply: FastifyReply, status: number, error: ErrorCode, message: string) => reply.code(status).send({ error, message });
const LIMIT = 100, SEARCH_LIMIT = 8;

/** Text responses worth compressing; video, images and woff2 are compressed already. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|xml|manifest\+json)|image\/svg\+xml)/;
/** The client's preferred encoding of br and gzip, honouring q=0 ("not this one"). */
export function pickEncoding(accept: string | undefined): 'br' | 'gzip' | null {
  const allowed = new Map<string, number>();
  for (const part of (accept ?? '').toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';');
    const q = params.map(p => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find(Boolean);
    if (name) allowed.set(name.trim(), q === undefined ? 1 : Number(q));
  }
  const ok = (name: string) => (allowed.get(name) ?? allowed.get('*') ?? 0) > 0;
  return ok('br') ? 'br' : ok('gzip') ? 'gzip' : null;
}

/**
 * The read API the EKO web app calls, answered from the edge's memory, plus the built web app itself, for the
 * deployment's chain (edge.chain). Accounts, agents and trading are served when a store is open; burn routes are not.
 */
/** Read methods the web app's wallet layer may relay (network badge, balances, token reads). Nothing that sends. */
export const RELAY_METHODS = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBalance', 'eth_getTransactionCount', 'eth_getCode', 'eth_call', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_getBlockByNumber', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_estimateGas']);

export function buildServer(edge: Edge, opts: { webDist?: string; landingDist?: string; logger?: boolean; rpc?: Rpc; store?: HistoryStore; historian?: Historian; funders?: FunderTracer; accounts?: AccountStore; trading?: Trading; maxTradeUsd?: number; flags?: ReadonlySet<string>; token?: { address: Address; symbol?: string }; features?: readonly LoadedFeature[]; alerts?: AlertInbox; onApproval?: (accountId: string, a: Approval) => void; trustProxyHops?: number; build?: BuildInfo; relay?: RelayClient; tokenSocials?: (address: string) => Promise<TokenSocials> } = {}): FastifyInstance {
  // Trust exactly the proxies in front of us (Railway: one hop), so a client cannot pick its own req.ip with X-Forwarded-For.
  // JSON bodies are small everywhere; the routes that need more (SIWE contract-wallet signatures, MCP batches) say so.
  const hops = opts.trustProxyHops ?? 1;
  const chain = edge.chain.profile, { text } = chain;
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: (_address: string, hop: number) => hop < hops, bodyLimit: 16_384 });
  // Compression, added first so every route below gets it: JSON and HTML at a light brotli level (gzip for clients
  // without br), at most a millisecond or two. Files come as streams and pass through: the web and landing builds ship
  // .br/.gz next to them, which the static block at the end serves as they are.
  app.addHook('onSend', async (req, reply, payload) => {
    if ((typeof payload !== 'string' && !Buffer.isBuffer(payload)) || req.method === 'HEAD' || reply.getHeader('content-encoding')) return payload;
    if (Buffer.byteLength(payload) < 1024 || !COMPRESSIBLE.test(String(reply.getHeader('content-type') ?? ''))) return payload;
    const vary = String(reply.getHeader('vary') ?? '');
    if (!/accept-encoding/i.test(vary)) reply.header('vary', vary ? `${vary}, accept-encoding` : 'accept-encoding');
    const encoding = pickEncoding(req.headers['accept-encoding']);
    if (!encoding) return payload;
    reply.header('content-encoding', encoding).removeHeader('content-length');
    return encoding === 'br' ? brotliCompressSync(payload, { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } }) : gzipSync(payload, { level: 6 });
  });
  app.addHook('onSend', async (_req, reply, payload) => { reply.header('cache-control', reply.getHeader('cache-control') ?? 'no-store'); return payload; });

  app.get('/health', async () => {
    const t = edge.tracker;
    return { ok: t.cursor > 0n, build: opts.build ?? { commit: null, builtAt: null }, head: Number(t.head), cursor: Number(t.cursor), lagBlocks: Number(t.head - t.cursor), coins: t.coins.size,
      assessed: edge.assessedCount, hypeUsd: edge.hype.latest, counters: edge.counters,
      // 'low' means the storage guard is refusing new user content (monitoring alerts on it; the free space itself is not shown).
      storage: storageOk() ? 'ok' : 'low', memory: opts.store ? { historian: opts.historian?.status() ?? null, funderQueue: opts.funders?.pending ?? null } : null };
  });

  const discoverLimit = limiter(20, 60_000);
  const resolveCoin = async (address: string, ip?: string): Promise<CoinState | undefined> => {
    const hit = edge.tracker.coin(address);
    if (hit) return hit;
    if (ip && !discoverLimit(ip)) return undefined;
    return edge.resolveCoin(address);
  };
  const coinOr404 = async (address: string, reply: FastifyReply, ip?: string) => {
    if (!isAddress(address, { strict: false })) { void fail(reply, 400, 'bad_request', 'Not an address.'); return null; }
    const coin = await resolveCoin(address, ip);
    if (!coin) {
      const msg = edge.chain.discover && edge.tracker.head > 0n
        ? `No active pool or launch found for this address on ${chain.name}.`
        : `EKO follows ${text.launches} from the last 24 hours on ${chain.name}; this coin is not one of them yet.`;
      void fail(reply, 404, 'not_found', msg);
      return null;
    }
    return coin;
  };
  // Newest activity first: an hour's volume, then age (rank.ts; the background checks follow the same order).
  const ranked = () => rankCoins(edge.tracker.coins.values(), edge.ctx().nowSec);

  const tradingConfig = opts.trading ? { routers: opts.trading.routers, spenders: opts.trading.spenders, permit2: opts.trading.permit2, maxTradeUsd: opts.maxTradeUsd ?? 1000 } : undefined;
  let mcpToolNames: () => string[] = () => [];
  const configView = () => publicConfig(tradingConfig, {
    accounts: !!opts.accounts,
    ...(opts.flags ? { flags: opts.flags } : {}),
    ...(opts.token ? { token: opts.token } : {}),
    mcp: { endpoint: '/mcp', transport: 'streamable-http', packsEndpoint: '/v1/packs', tools: mcpToolNames() },
  }, chain);
  app.get('/v1/config', async () => configView());
  const agents = opts.accounts ? new AgentStore(opts.accounts.db) : undefined;
  // Mission Control's live view of each agent's MCP calls, pushed to the owner's sockets (ws.ts wires the push).
  const activity = agents ? new AgentActivityLog(edge, accountPush(app)) : undefined;
  let auth: ReturnType<typeof registerAccountRoutes> | undefined;
  if (opts.accounts && agents) {
    // Sign-in's contract-wallet check gets its own small slice of the RPC, never the tracker's whole lane.
    auth = registerAccountRoutes(app, { store: opts.accounts, chain, ...(opts.alerts ? { alerts: opts.alerts } : {}), ...(opts.rpc ? { rpc: budgetedRpc(opts.rpc, { perMin: 60, inFlight: 4 }) } : {}), onErase: (id) => { for (const a of agents.list(id)) activity?.forget(a.id); agents.erase(id); opts.trading?.erase(id); } });
    if (opts.trading) registerTradeRoutes(app, opts.trading, auth);
    registerAgentRoutes(app, agents, auth, { mcpUrl: (req) => `${req.protocol}://${req.headers['x-forwarded-host'] ?? req.headers.host}/mcp`, ...(opts.onApproval ? { onApproval: opts.onApproval } : {}), ...(activity ? { activity } : {}) });
  } else app.get('/v1/me', async (_req, reply) => fail(reply, 401, 'wallet_auth_required', `Accounts are not open on EKO for ${chain.name} yet.`));

  // Yield periodically during multi-coin builds so HTTP routes (/health, /, static assets) never freeze behind a rebuild.
  const yieldLoop = () => new Promise<void>(r => setImmediate(r));

  // The radar list is the same for every visitor and building it judges up to 100 coins, which can take seconds when
  // verdicts are due. So it is shared and built cooperatively: a list under RADAR_FRESH_MS old is served as is; an
  // older one, up to RADAR_STALE_MS, is served at once while one background rebuild runs; only a missing or very old
  // list is awaited by API visitors (landing "/" never blocks).
  const RADAR_FRESH_MS = 6_000, RADAR_STALE_MS = 60_000;
  const TOTALS_CACHE_MS = 30_000;
  type RadarBody = { rows: RadarRow[]; cursor: null; delayedSec: number; totals: { coins: number; clear: number; monitor: number; pending: number; danger: number; evaluatedToday: number; honeypotsRefused: number; dangerAllTime?: number } };
  let radarCache: { at: number; body: RadarBody } | null = null, radarJob: Promise<RadarBody> | null = null;
  let totalsCache: { at: number; refused: number; dangerAllTime?: number } | null = null;
  const cachedTotals = () => {
    const nowMs = Date.now();
    if (!totalsCache || nowMs - totalsCache.at >= TOTALS_CACHE_MS) {
      const refused = opts.store ? countLiveHoneypots(opts.store, edge) : 0;
      const dangerAllTime = opts.store ? countLiveDanger(opts.store) : undefined;
      totalsCache = { at: nowMs, refused, ...(dangerAllTime !== undefined ? { dangerAllTime } : {}) };
    }
    return {
      refused: Math.max(edge.today().honeypotsRefused, totalsCache.refused),
      ...(totalsCache.dangerAllTime !== undefined ? { dangerAllTime: totalsCache.dangerAllTime } : {}),
    };
  };
  const allTimeRefused = () => cachedTotals().refused;
  const buildRadarAsync = async (): Promise<RadarBody> => {
    const ctx = edge.ctx();
    const top = ranked().slice(0, LIMIT);
    const rows: RadarRow[] = [];
    for (let i = 0; i < top.length; i++) {
      if (i > 0 && i % 10 === 0) await yieldLoop();
      const c = top[i]!;
      rows.push(radarRow(c, edge.assessment(c.token), ctx, i + 1));
    }
    // Counts use each coin's last verdict: recomputing every coin's verdict per request stalls the server.
    const levels = [...edge.tracker.coins.values()].map(c => edge.cachedLevel(c.token));
    const count = (l: string) => levels.filter(x => x === l).length;
    const t = cachedTotals();
    return { rows, cursor: null, delayedSec: 0, totals: { coins: levels.length, clear: count('clear'), monitor: count('monitor'), pending: count('pending'),
      danger: count('danger'), evaluatedToday: edge.today().assessed, honeypotsRefused: t.refused, ...(t.dangerAllTime !== undefined ? { dangerAllTime: t.dangerAllTime } : {}) } };
  };
  const rebuildRadar = (defer: boolean) => radarJob ??= (async () => {
    if (defer) await yieldLoop();
    const body = await buildRadarAsync();
    radarCache = { at: Date.now(), body };
    return body;
  })().finally(() => { radarJob = null; });
  const radar = async () => {
    const age = radarCache ? Date.now() - radarCache.at : Infinity;
    if (radarCache && age < RADAR_FRESH_MS) return current(radarCache.body);
    if (radarCache && age < RADAR_STALE_MS) { void rebuildRadar(true).catch(() => undefined); return current(radarCache.body); }
    return current(await rebuildRadar(false));
  };
  // Features' figures are read as each response goes out, not when the shared list was built (up to RADAR_STALE_MS
  // earlier): a feature's own route and the list then answer from the same figure at the same moment. A read is a
  // cache lookup per row (RowExtras), so this costs next to nothing.
  const current = <B extends { rows: RadarRow[] }>(body: B): B => !rowExtras.size ? body
    : { ...body, rows: body.rows.map(r => { const c = edge.tracker.coin(r.address); const { extras: _, ...plain } = r; return c ? withExtras(c, plain as RadarRow) : plain as RadarRow; }) };
  // Features' figures on each row (features/index.ts RowExtras), under their flag; none while no feature adds one.
  const rowExtras = new Map<string, (coin: CoinState) => unknown>();
  const rowsPlace: RowExtras = { add: (flag, read) => { rowExtras.set(flag, read); } };
  const withExtras = <R extends object>(c: CoinState, row: R): R => {
    if (!rowExtras.size) return row;
    const extras: Record<string, unknown> = {};
    for (const [flag, read] of rowExtras) { try { const v = read(c); if (v !== undefined) extras[flag] = v; } catch { /* nothing from this feature */ } }
    return Object.keys(extras).length ? { ...row, extras } : row;
  };
  // The MCP coins tool's list: the Radar's order (most traded in the last hour, quiet coins newest first) over the
  // COINS_POOL first coins, built like the Radar list (shared by every agent, rebuilt cooperatively once stale).
  const COINS_FRESH_MS = 10_000, COINS_STALE_MS = 120_000;
  let coinsCache: { at: number; rows: RadarRow[] } | null = null, coinsJob: Promise<RadarRow[]> | null = null;
  const rebuildCoins = (defer: boolean) => coinsJob ??= (async () => {
    if (defer) await yieldLoop();
    const ctx = edge.ctx(), pool = ranked().slice(0, COINS_POOL), rows: RadarRow[] = [];
    for (let i = 0; i < pool.length; i++) {
      if (i > 0 && i % 10 === 0) await yieldLoop();
      const c = pool[i]!;
      rows.push(withExtras(c, radarRow(c, edge.assessment(c.token), ctx, i + 1)));
    }
    coinsCache = { at: Date.now(), rows };
    return rows;
  })().finally(() => { coinsJob = null; });
  const coinRows = async () => {
    const age = coinsCache ? Date.now() - coinsCache.at : Infinity;
    if (coinsCache && age < COINS_FRESH_MS) return coinsCache.rows;
    if (coinsCache && age < COINS_STALE_MS) { void rebuildCoins(true).catch(() => undefined); return coinsCache.rows; }
    return rebuildCoins(false);
  };
  // Public events for the MCP watch tool (launches, graduations, verdict changes, and what features post).
  const watch = new WatchStream(edge);
  app.addHook('onClose', async () => watch.stop());
  const mcp = registerMcp(app, { edge, coinRows, watch, ...(activity ? { activity } : {}), ...(opts.store ? { store: opts.store } : {}), ...(agents ? { agents } : {}), ...(opts.trading ? { trading: opts.trading } : {}),
    extras: (c) => { const row = withExtras(c, {}) as { extras?: Record<string, unknown> }; return row.extras; } });
  mcpToolNames = mcp.toolNames;

  app.get('/v1/radar', radar);
  app.get('/v2/radar', radar);
  // One coin's row, for its page (it needs only this, not the 100-row list): from the shared list when the coin is on
  // it, else built for that coin alone. `row` is null for a coin the edge does not follow.
  const oneRow = async (req: { params: { address: string }; ip?: string }) => {
    const key = req.params.address.toLowerCase();
    const listed = radarCache?.body.rows.find(r => r.address.toLowerCase() === key);
    if (listed) return { row: current({ rows: [listed] }).rows[0] };
    const coin = isAddress(req.params.address, { strict: false }) ? await resolveCoin(req.params.address, req.ip) : undefined;
    return { row: coin ? withExtras(coin, radarRow(coin, edge.assessment(coin.token), edge.ctx(), 0)) : null };
  };
  app.get<{ Params: { address: string } }>('/v1/radar/:address', oneRow);
  app.get<{ Params: { address: string } }>('/v2/radar/:address', oneRow);

  // Shared stale-while-revalidate cache per New pairs column: /pairs fires all three stages at once, so caching and
  // yielding cooperatively keeps /v2/pairs fast without freezing the event loop behind 100 synchronous assessments.
  const PAIRS_FRESH_MS = 6_000, PAIRS_STALE_MS = 60_000;
  const VALID_STAGES = new Set<PairRow['column']>(['new', 'near_grad', 'migrated']);
  type PairsBody = { rows: PairRow[]; cursor: null; delayedSec: number; today: { launches: number; medianFirstScanSec: number | null; refused: number } };
  const pairsCache = new Map<PairRow['column'], { at: number; body: PairsBody }>();
  const pairsJobs = new Map<PairRow['column'], Promise<PairsBody>>();
  const buildPairsAsync = async (stage: PairRow['column']): Promise<PairsBody> => {
    const ctx = edge.ctx();
    // Pick the column's coins first (cheap), then build rows (each computes a verdict) cooperatively for the page only.
    // New: newest first. About to graduate: closest to the line first. Graduated: latest graduation first.
    const order = stage === 'near_grad' ? (a: CoinState, b: CoinState) => (progressBps(b, ctx) ?? 0) - (progressBps(a, ctx) ?? 0) || b.ts - a.ts
      : stage === 'migrated' ? (a: CoinState, b: CoinState) => (b.graduatedTs ?? b.ts) - (a.graduatedTs ?? a.ts) : (a: CoinState, b: CoinState) => b.ts - a.ts;
    const allCoins = [...edge.tracker.coins.values()];
    const picked = allCoins.filter(c => pairColumn(c, ctx) === stage).sort(order).slice(0, LIMIT);
    const rows: PairRow[] = [];
    for (let i = 0; i < picked.length; i++) {
      if (i > 0 && i % 10 === 0) await yieldLoop();
      const c = picked[i]!;
      rows.push(pairRow(c, edge.assessment(c.token), ctx));
    }
    const today = allCoins.filter(c => ctx.nowSec - c.ts < 86_400);
    // From each coin's first check (kept across restarts), not its latest: a restart re-checks every coin, and a
    // restored day-old coin read as 'first scanned' hours after launch (the median jumped to ~6.5 h after a deploy).
    const firstScan = today.map(c => c.firstScanSec !== undefined && c.firstScanSec >= 0 ? c.firstScanSec - c.ts : null).filter((v): v is number => v !== null && v >= 0).sort((a, b) => a - b);
    return { rows, cursor: null, delayedSec: 0, today: { launches: today.length, medianFirstScanSec: firstScan.length ? Math.round(firstScan[Math.floor(firstScan.length / 2)]!) : null,
      refused: allTimeRefused() } };
  };
  const rebuildPairs = (stage: PairRow['column'], defer: boolean) => {
    const existing = pairsJobs.get(stage);
    if (existing) return existing;
    const job = (async () => {
      if (defer) await yieldLoop();
      const body = await buildPairsAsync(stage);
      pairsCache.set(stage, { at: Date.now(), body });
      return body;
    })().finally(() => { pairsJobs.delete(stage); });
    pairsJobs.set(stage, job);
    return job;
  };
  app.get<{ Querystring: { stage?: unknown } }>('/v2/pairs', async (req, reply) => {
    const rawStage = req.query.stage;
    if (rawStage !== undefined && (typeof rawStage !== 'string' || !VALID_STAGES.has(rawStage as PairRow['column']))) {
      return fail(reply, 400, 'bad_request', 'stage must be new, near_grad, or migrated.');
    }
    const stage = (rawStage ?? 'new') as PairRow['column'];
    const hit = pairsCache.get(stage), age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < PAIRS_FRESH_MS) return hit.body;
    if (hit && age < PAIRS_STALE_MS) { void rebuildPairs(stage, true).catch(() => undefined); return hit.body; }
    return rebuildPairs(stage, false);
  });

  // The header search box: a ticker or name among the coins the edge follows, best match first (exact address, exact
  // ticker, ticker prefix, name prefix, then either containing it), newest first within each. A pasted address opens
  // the coin page without asking; it comes here only to be matched like any other text.
  /** Coins the edge follows matching a ticker or name, best first (exact address, exact ticker, ticker prefix, name prefix,
   *  then either containing it), newest first within each, with each one's rank (0 and 1 are exact). */
  const findCoins = (raw: string) => {
    const q = raw.trim().replace(/^\$/, '').toLowerCase().slice(0, 64);
    if (!q) return [];
    const rank = (c: CoinState) => {
      // The probe's name and symbol first, as the pages show them (a launch event can leave the tracker's empty).
      const p = edge.probes.get(c.token.toLowerCase());
      const sym = (p?.symbol || c.symbol || '').toLowerCase(), name = (p?.name || c.name || '').toLowerCase();
      return c.token.toLowerCase() === q ? 0 : sym === q ? 1 : sym.startsWith(q) ? 2 : name.startsWith(q) ? 3 : sym.includes(q) || name.includes(q) ? 4 : -1;
    };
    return [...edge.tracker.coins.values()].map(c => ({ rank: rank(c), coin: c })).filter(m => m.rank >= 0)
      .sort((a, b) => a.rank - b.rank || b.coin.ts - a.coin.ts).slice(0, SEARCH_LIMIT);
  };
  // The header search box: a ticker or name among the coins the edge follows. A pasted address opens the coin page
  // without asking; it comes here only to be matched like any other text.
  app.get<{ Querystring: { q?: string } }>('/v1/search', async (req) => {
    const raw = String(req.query.q ?? '').trim();
    let matches = findCoins(raw);
    if (!matches.length && isAddress(raw, { strict: false })) {
      const discovered = await resolveCoin(raw, req.ip);
      if (discovered) matches = [{ rank: 0, coin: discovered }];
    }
    const ctx = edge.ctx();
    return { rows: matches.map(m => coinSummary(m.coin, edge.assessment(m.coin.token), ctx)) };
  });

  // A scan: the /scan page, share links (/scan/<address>) and API clients ask for one coin by address, ticker or name.
  // An address of a coin the edge follows (or discovered on-chain on demand), or a single match, is answered with its
  // card (verdict, sell check, flow); several matches are offered to pick from; anything else says plainly why.
  const scan = async (raw: string, ip?: string): Promise<ScanResult> => {
    const q = raw.trim().slice(0, 80), share = (id: string) => `/scan/${encodeURIComponent(id)}`;
    const ready = async (c: CoinState): Promise<ScanResult> => ({ id: c.token, status: 'ready', card: coinCard(c, await edge.fresh(c), edge.ctx()), shareUrl: share(c.token) });
    if (isAddress(q, { strict: false })) {
      const c = await resolveCoin(q, ip);
      return c ? ready(c) : { id: q, status: 'not_found', shareUrl: share(q), message: edge.chain.discover && edge.tracker.head > 0n
        ? `No active pool or launch found for this address on ${chain.name}.`
        : `EKO follows ${text.launches} from the last 24 hours on ${chain.name}; this coin is not one of them.` };
    }
    const found = findCoins(q), exact = found.filter(m => m.rank <= 1);
    if (exact.length === 1 || found.length === 1) return ready((exact[0] ?? found[0])!.coin);
    if (!found.length) return { id: q, status: 'not_found', shareUrl: share(q), message: `No coin called "${q.slice(0, 40)}" among the coins EKO follows. Paste its contract address.` };
    const ctx = edge.ctx();
    return { id: q, status: 'ambiguous', shareUrl: share(q), candidates: found.map(m => coinSummary(m.coin, edge.assessment(m.coin.token), ctx)) };
  };
  app.get<{ Querystring: { q?: string } }>('/v1/scan', async (req, reply) => {
    const q = String(req.query.q ?? '').trim();
    return q ? scan(q, req.ip) : fail(reply, 400, 'bad_request', 'Give a contract address, ticker or name as q.');
  });
  app.post<{ Body: { query?: unknown } }>('/v1/scan', { bodyLimit: 4096 }, async (req, reply) => {
    const q = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    return q ? scan(q, req.ip) : fail(reply, 400, 'bad_request', 'Give a contract address, ticker or name as query.');
  });
  app.get<{ Params: { id: string } }>('/v1/scan/:id', async (req) => scan(decodeURIComponent(req.params.id), req.ip));

  const feed = async (req: { query: { kinds?: string } }) => {
    const kinds = new Set((req.query.kinds ?? '').split(',').filter(Boolean));
    const rows = [...edge.tracker.feed].reverse().filter(e => !kinds.size || kinds.has(e.kind)).slice(0, LIMIT).map(e => feedItem(e, edge.assessment(e.coin), edge.tracker.coin(e.coin)));
    return { rows, cursor: null };
  };
  app.get<{ Querystring: { kinds?: string } }>('/v1/feed', feed);
  app.get<{ Querystring: { kinds?: string } }>('/v2/feed', feed);

  app.get<{ Params: { address: string } }>('/v1/coins/:address', async (req, reply) => {
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    return coinCard(coin, await edge.fresh(coin), edge.ctx());
  });
  app.get<{ Params: { address: string } }>('/v1/coins/:address/verdict', async (req, reply) => {
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    return (await edge.fresh(coin))?.verdict ?? pendingVerdict(coin, Number(edge.tracker.head));
  });
  const replayLimit = limiter(60, 60_000);
  app.get<{ Params: { address: string } }>('/v1/coins/:address/sell-check/replay', async (req, reply) => {
    if (!replayLimit(req.ip)) return fail(reply, 429, 'rate_limited', 'Too many requests; slow down.');
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    const assessment = edge.assessment(coin.token) ?? await edge.fresh(coin);
    if (!assessment) return fail(reply, 404, 'not_found', 'Coin has not been assessed yet.');
    const route = edge.chain.sellRoute?.(coin, assessment) ?? null;
    if (!route) return fail(reply, 404, 'not_found', 'No standalone eth_call sell-check route is available for this coin.');
    const sizeWei = assessment.probe?.sizeWei ? BigInt(assessment.probe.sizeWei) : 500_000_000_000_000_000n;
    const replay = buildSellCheckReplay(route, sizeWei);
    if (!replay) return fail(reply, 404, 'not_found', 'Could not build an eth_call replay payload for this route.');
    return {
      coin: coin.token,
      chain: {
        key: edge.chain.profile.key,
        id: edge.chain.profile.id,
        name: edge.chain.profile.name,
        rpcUrl: edge.chain.profile.publicRpc,
      },
      reported: {
        verdict: assessment.verdict.level,
        block: assessment.probe ? Number(assessment.probe.block) : assessment.block,
        status: assessment.probe?.status ?? 'unavailable',
        reason: assessment.probe?.reason ?? null,
        exitCostPct: assessment.probe?.exitCostPct ?? null,
        spentWei: assessment.probe?.spentWei ?? null,
        returnedWei: assessment.probe?.returnedWei ?? null,
        sizeWei: sizeWei.toString(),
      },
      replay,
      note: 'POST replay.jsonRpc directly to chain.rpcUrl to independently execute the buy-then-sell simulation on-chain without trusting EKO.',
    };
  });
  const socialsLimit = limiter(60, 60_000);
  app.get<{ Params: { address: string } }>('/v1/coins/:address/socials', async (req, reply) => {
    if (!socialsLimit(req.ip)) return fail(reply, 429, 'rate_limited', 'Too many requests; slow down.');
    if (!isAddress(req.params.address, { strict: false })) return fail(reply, 400, 'bad_request', 'Not an address.');
    const address = req.params.address.toLowerCase();
    const data = opts.tokenSocials ? await opts.tokenSocials(address) : { websites: [], socials: [] };
    reply.header('cache-control', 'public, max-age=60');
    return {
      address,
      source: 'dexscreener' as const,
      websites: data.websites,
      socials: data.socials,
      ...(data.headerUrl ? { headerUrl: data.headerUrl } : {}),
    };
  });
  // The v2 Guard assessment is not computed by the edge yet: the client falls back to the v1 card and verdict.
  app.get<{ Params: { address: string } }>('/v2/coins/:address', async () => ({ version: 2, card: null }));
  app.get<{ Params: { address: string } }>('/v2/coins/:address/verdict', async () => ({ version: 2, verdict: null }));

  const COIN_CACHE_MAX = 12;
  type CandlesBody = { tf: Timeframe; bars: Bar[]; asOfBlock: number; firstTradeTs: number | null; lastTradeTs: number | null; unavailable?: string[] };
  const candlesCache = new WeakMap<CoinState, Map<string, CandlesBody>>();
  const flowCache = new WeakMap<CoinState, Map<string, Flow>>();
  const holderQualityCache = new WeakMap<CoinState, { key: string; value: HolderQuality }>();
  const preCallCache = new WeakMap<CoinState, Map<string, PreCallReport>>();
  const analyticsLimit = limiter(120, 60_000);
  const coinCacheGet = <V>(store: WeakMap<CoinState, Map<string, V>>, coin: CoinState, key: string): V | undefined => {
    const m = store.get(coin);
    if (!m) return undefined;
    const hit = m.get(key);
    if (hit === undefined) return undefined;
    m.delete(key);
    m.set(key, hit);
    return hit;
  };
  const coinCacheSet = <V>(store: WeakMap<CoinState, Map<string, V>>, coin: CoinState, key: string, value: V): void => {
    let m = store.get(coin);
    if (!m) { m = new Map(); store.set(coin, m); }
    if (m.has(key)) m.delete(key);
    m.set(key, value);
    while (m.size > COIN_CACHE_MAX) {
      const oldest = m.keys().next().value;
      if (oldest !== undefined) m.delete(oldest);
      else break;
    }
  };

  app.get<{ Params: { address: string }; Querystring: { tf?: string; from?: string; to?: string } }>('/v1/coins/:address/candles', async (req, reply) => {
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    const tf = (req.query.tf && req.query.tf in TIMEFRAMES ? req.query.tf : '1m') as Timeframe;
    const ctx = edge.ctx(), from = Number(req.query.from ?? 0), to = Number(req.query.to ?? ctx.nowSec);
    const lastTradeTs = coin.trades.at(-1)?.ts ?? null;
    const toBucket = Number.isFinite(to) && to >= (lastTradeTs ?? 0) ? Math.floor(to / 5) : to;
    const cacheKey = `${tf}:${from}:${toBucket}:${activityKey(coin)}:${usdBucket(ctx.hypeUsd)}`;
    const hit = coinCacheGet(candlesCache, coin, cacheKey);
    if (hit) return hit.asOfBlock === ctx.head ? hit : { ...hit, asOfBlock: ctx.head };
    const hypeUsd = ctx.hypeUsd;
    const body: CandlesBody = { tf, bars: hypeUsd ? barsFromTrades(coin.trades, tf, hypeUsd, from, to, unitScale(coin)).slice(-MAX_BARS) : [], asOfBlock: ctx.head,
      firstTradeTs: coin.trades[0]?.ts ?? null, lastTradeTs, ...(hypeUsd ? {} : { unavailable: ['price'] }) };
    coinCacheSet(candlesCache, coin, cacheKey, body);
    return body;
  });
  // Wallet labels (agent / crew / human) are not computed by the edge yet: no markers rather than unlabelled ones.
  app.get('/v1/coins/:address/markers', async () => ({ markers: [], unavailable: ['labels'] }));
  app.get<{ Params: { address: string }; Querystring: { window?: string } }>('/v1/coins/:address/flow', async (req, reply) => {
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    const window = (['5m', '1h', '24h'].includes(req.query.window ?? '') ? req.query.window : '1h') as '5m' | '1h' | '24h';
    const ctx = edge.ctx();
    const cacheKey = `${window}:${activityKey(coin)}:${usdBucket(ctx.hypeUsd)}:${Math.floor(ctx.nowSec / 5)}`;
    const hit = coinCacheGet(flowCache, coin, cacheKey);
    if (hit) return hit.meta?.asOfBlock === ctx.head ? hit : { ...hit, ...(hit.meta ? { meta: { ...hit.meta, asOfBlock: ctx.head } } : {}) };
    // Measured buy / sell activity, largest wallets and latest trades; the label split stays named missing (views.ts).
    const body = flowView(coin, ctx, window, edge.chain.excluded(coin));
    coinCacheSet(flowCache, coin, cacheKey, body);
    return body;
  });
  app.get<{ Params: { address: string }; Querystring: { wallet?: string } }>('/v1/coins/:address/position', async (req, reply) => {
    const rawWallet = typeof req.query.wallet === 'string' ? req.query.wallet.trim() : '';
    if (!isAddress(rawWallet, { strict: false })) return fail(reply, 400, 'bad_request', 'Not a wallet address.');
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    const wallet = rawWallet.toLowerCase();
    const ctx = edge.ctx();
    const book = positionsOf(coin, { excluded: edge.chain.excluded(coin) });
    const pos = book.wallets.find(w => w.wallet === wallet);
    return {
      coin: coin.token,
      wallet,
      found: !!pos,
      spentNative: pos?.spent ?? 0,
      receivedNative: pos?.received ?? 0,
      costNative: pos?.cost ?? 0,
      realizedNative: pos?.realized ?? 0,
      entryNative: pos?.entry ?? null,
      buys: pos?.buys ?? 0,
      sells: pos?.sells ?? 0,
      nativeUsd: ctx.hypeUsd,
    };
  });
  app.get<{ Params: { address: string } }>('/v2/coins/:address/holder-quality', async (req, reply) => {
    if (!analyticsLimit(req.ip)) return fail(reply, 429, 'rate_limited', 'Too many requests; slow down.');
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    const ctx = edge.ctx();
    const key = `${activityKey(coin)}:${usdBucket(ctx.hypeUsd)}:${Math.floor(ctx.nowSec / 30)}`;
    const hit = holderQualityCache.get(coin);
    if (hit?.key === key) return hit.value.asOfBlock === ctx.head ? hit.value : { ...hit.value, asOfBlock: ctx.head };
    const excluded = edge.chain.excluded(coin);
    const book = positionsOf(coin, { excluded });
    const value = holderQuality(coin, book, { excluded, nativeUsd: ctx.hypeUsd, asOfBlock: ctx.head, nowSec: ctx.nowSec });
    holderQualityCache.set(coin, { key, value });
    return value;
  });
  app.get<{ Params: { address: string }; Querystring: { at?: string; windowMin?: string } }>('/v2/coins/:address/precall', async (req, reply) => {
    if (!analyticsLimit(req.ip)) return fail(reply, 429, 'rate_limited', 'Too many requests; slow down.');
    const coin = await coinOr404(req.params.address, reply, req.ip); if (!coin) return reply;
    const ctx = edge.ctx();
    const rawAt = req.query.at;
    const rawWin = req.query.windowMin;
    if (Array.isArray(rawAt) || Array.isArray(rawWin)) return fail(reply, 400, 'bad_request', 'at and windowMin must be single integers.');
    const callTs = rawAt === undefined ? ctx.nowSec - DEFAULT_WINDOW_MIN * 60 : Number(rawAt);
    const windowMin = rawWin === undefined ? DEFAULT_WINDOW_MIN : Number(rawWin);
    if (!Number.isInteger(callTs) || callTs < 1_577_836_800 || callTs > ctx.nowSec + 300) {
      return fail(reply, 400, 'bad_request', 'at must be a valid Unix timestamp in seconds.');
    }
    if (!Number.isInteger(windowMin) || windowMin < MIN_WINDOW_MIN || windowMin > MAX_WINDOW_MIN) {
      return fail(reply, 400, 'bad_request', `windowMin must be a whole number from ${MIN_WINDOW_MIN} to ${MAX_WINDOW_MIN}.`);
    }
    const cacheKey = `${callTs}:${windowMin}:${activityKey(coin)}:${usdBucket(ctx.hypeUsd)}`;
    const hit = coinCacheGet(preCallCache, coin, cacheKey);
    if (hit) return hit.asOfBlock === ctx.head ? hit : { ...hit, asOfBlock: ctx.head };
    const excluded = edge.chain.excluded(coin);
    const value = preCallReport(coin, {
      callTs,
      windowMin,
      excluded,
      sniperBlocks: chain.sniperBlocks,
      bundle: chain.playbooks.bundle_dump,
      ...(edge.chain.publicRouters ? { publicRouters: edge.chain.publicRouters } : {}),
      native: chain.native,
      nativeUsd: ctx.hypeUsd,
      asOfBlock: ctx.head,
      nowSec: ctx.nowSec,
    });
    coinCacheSet(preCallCache, coin, cacheKey, value);
    return value;
  });

  if (opts.store) registerMemoryRoutes(app, edge, { store: opts.store, ...(opts.historian ? { historian: opts.historian } : {}), ...(opts.funders ? { funders: opts.funders } : {}), ...(opts.trading ? { trading: { routers: opts.trading.routers, permit2: opts.trading.permit2 } } : {}) });
  else {
    app.get('/v1/scoreboard', async () => {
      const through = new Date().toISOString();
      const unavailable = { status: 'unavailable' as const, reason: 'monitoring_missing' as const };
      return { rows: [], cursor: null, counters: { refused: edge.counters.honeypotsRefused, missed: null, since: edge.counters.startedAt },
        availability: { refused: { status: 'observed' as const, since: edge.counters.startedAt, through }, missed: unavailable, grades: unavailable,
          forecasts: unavailable, cohort: unavailable, milestones: unavailable }, snapshot: String(Number(edge.tracker.head)) };
    });
    app.get('/v1/proof', async () => {
      const explorerBase = edge.chain.profile.explorerUrl.replace(/\/$/, '');
      const contracts = opts.trading ? [
        ...opts.trading.routers.map((address, i) => ({ role: i === 0 ? 'router' : `router_${i + 1}`, address, explorer: `${explorerBase}/address/${address}` })),
        { role: 'permit2', address: opts.trading.permit2, explorer: `${explorerBase}/address/${opts.trading.permit2}` },
      ] : [];
      return {
        chain: {
          key: edge.chain.profile.key,
          id: edge.chain.profile.id,
          name: edge.chain.profile.name,
          rpcUrl: edge.chain.profile.publicRpc,
          explorerUrl: edge.chain.profile.explorerUrl,
        },
        contracts,
        asOfBlock: Number(edge.tracker.head),
        asOf: new Date().toISOString(),
        totals: {
          launchesTracked: 0, tradedLaunches: 0,
          honeypotsRefused: edge.counters.honeypotsRefused, honeypotsMissed: null, dangerFlagsTotal: 0,
          gradedCalls: 0, clearHits: 0, clearMisses: 0, dangerHits: 0, dangerMisses: 0,
          since: edge.counters.startedAt,
        },
        methodology: {
          sellCheck: 'sell-check-1',
          antiSnipeExcluded: true,
          summary: 'Read-only buy-then-sell eth_call simulation using an ephemeral state-override probe at a pinned block after any launchpad anti-snipe fee decay window ends. No custom EKO contracts are deployed or required.',
          gradingDefinitions: 'Graded calls compare a coin’s first live verdict at launch (before post-launch insider selling occurs) against its 24h on-chain outcome: honeypot (sell simulation failed), rugged (price fell >=90% from peak while deployer/linked insiders sold), dumped (deployer/linked insiders sold >50% of holdings and >=1% of supply in hour 1), or survived (none of these). A clearMiss means no launch-time flags were present but insiders later dumped/rugged; missed honeypots are counted separately in honeypotsMissed.',
          sellCheckSource: 'https://github.com/eko-labs/eko-terminal/blob/main/packages/chain/src/simulation/sell-check.ts',
          rulesSource: 'https://github.com/eko-labs/eko-terminal/tree/main/packages/playbooks',
          scoreMathSource: 'https://github.com/eko-labs/eko-terminal/blob/main/packages/shared/src/score.ts',
          outcomesSource: 'https://github.com/eko-labs/eko-terminal/blob/main/apps/edge/src/outcomes.ts',
          replayScript: 'https://github.com/eko-labs/eko-terminal/blob/main/scripts/verify-catches.mjs',
          liveReplayEndpoint: '/v1/coins/:address/sell-check/replay',
          ciVerification: 'https://github.com/eko-labs/eko-terminal/actions/workflows/verify-catches.yml',
          replayCommand: 'node scripts/verify-catches.mjs',
        },
        recentRefusals: [],
        recentDangerCatches: [],
      };
    });
  }


  // Bounded read-only JSON-RPC relay for the wallet layer: one request per call, allowlisted methods only.
  // It runs on its own public-RPC client (relay.ts), never on the metered lanes the tracker and safety checks use.
  const relay = opts.relay ?? (opts.rpc ? relayFromRpc(opts.rpc) : undefined);
  app.post<{ Body: { jsonrpc?: string; id?: number | string; method?: string; params?: unknown[] } }>('/v1/rpc', { bodyLimit: 16_384 }, async (req, reply) => {
    const { id = 1, method, params = [] } = req.body ?? {};
    if (!relay || typeof method !== 'string' || !RELAY_METHODS.has(method) || !Array.isArray(params) || params.length > 4) {
      return reply.code(400).send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not available' } });
    }
    if (method === 'eth_getBlockByNumber' && params[1] === true) return reply.code(400).send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Full blocks are not relayed' } });
    try { return { jsonrpc: '2.0', id, result: await relay.request(req.ip, { method, params }) }; }
    catch (e) {
      if (e instanceof RelayBusy) return reply.code(429).send({ jsonrpc: '2.0', id, error: { code: -32005, message: 'Too many requests; slow down.' } });
      return reply.code(502).send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Upstream RPC unavailable' } });
    }
  });

  app.get('/v2/ghost-reports', async () => ({ records: [] }));
  // The web app's anonymous usage pings: accepted and dropped (this build keeps no usage record), so pages log no 404.
  app.post('/v1/telemetry', { bodyLimit: 16_384 }, async (_req, reply) => reply.code(204).send());
  // Grade outcomes need the scoreboard's graded history, which this build does not keep: an empty answer, not a 404.
  app.get('/v1/scoreboard/grades', async (_req, reply) => reply.code(204).send());
  registerSecurityTxt(app);

  // Link previews and the page description for a shared coin page (the web asks for /coin/<address>). Other share paths
  // (scans, bags, receipts) have no server-side record on this build: an empty answer, not a 404, so pages log no error.
  app.get<{ Querystring: { path?: string } }>('/v1/share-meta', async (req, reply) => {
    const m = /^\/coin\/(0x[0-9a-fA-F]{40})$/.exec(String(req.query.path ?? ''));
    const coin = m && isAddress(m[1]!) ? edge.tracker.coin(m[1]!) : undefined;
    if (!coin) return reply.code(204).send();
    const a = edge.assessment(coin.token), level = a?.verdict.level ?? 'pending';
    const symbol = (a?.symbol ?? coin.symbol ?? '').replace(/[^\p{L}\p{N} ._$-]/gu, '').slice(0, 24) || coin.token.slice(0, 10);
    // A Clear grade on part of the coin's history (EKO joined after launch) is not "No flags": the holder checks never
    // ran. Same word as the coin page's chip.
    const word = level === 'clear' && a?.verdict.historyPartial ? 'Partly checked'
      : ({ clear: 'No flags', monitor: 'Monitor', danger: 'Danger' } as Record<string, string>)[level] ?? 'Being checked';
    const site = `${req.protocol}://${String(req.headers['x-forwarded-host'] ?? req.headers.host)}`;
    return { title: `$${symbol} · ${word} · EKO`, url: `${site}/coin/${coin.token}`,
      description: `${word} on EKO's checks for $${symbol} (${edge.chain.profile.name}). Buyer risk at one block, not a buy recommendation. DYOR.` };
  });

  // Post-launch features that are on (features/index.ts): their routes come before the catch-all below.
  for (const feature of opts.features ?? []) feature.register({ app, edge, rows: rowsPlace, mcp, ...(opts.store ? { store: opts.store } : {}), ...(opts.accounts ? { accounts: opts.accounts } : {}), ...(auth ? { auth } : {}), ...(opts.alerts ? { alerts: opts.alerts } : {}), ...(opts.rpc ? { rpc: opts.rpc } : {}), ...(opts.funders ? { funders: opts.funders } : {}) });

  // Everything else under the API is not served yet.
  app.all('/v1/*', async (_req, reply) => fail(reply, 404, 'not_found', `Not available on EKO for ${chain.name} yet.`));
  app.all('/v2/*', async (_req, reply) => fail(reply, 404, 'not_found', `Not available on EKO for ${chain.name} yet.`));

  // The terminal's build everywhere, the marketing landing's own build at "/" with its assets under /site/
  // (the layout EKO's server used). Without a landing build, "/" is the terminal's entry page.
  const web = opts.webDist ? resolve(opts.webDist) : null;
  if (web && existsSync(resolve(web, 'index.html'))) {
    // The terminal's page carries the public config inline (the same JSON as /v1/config), so the first render already
    // knows the features, plan and trading state: no sidebar item, plan chip or trade panel changes size when the
    // config request returns (layout shift). `<` is escaped so the JSON can never close the script element.
    const shellFile = readFileSync(resolve(web, 'index.html'), 'utf8');
    const inlineConfig = () => `<script id="eko-config" type="application/json">${JSON.stringify(configView()).replace(/</g, '\\u003c')}</script>`;
    const shell = { toString: () => shellFile.replace('<!--eko:head-->', `<!--eko:head-->${inlineConfig()}`) };
    const HTML_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
    const sendHtml = (reply: FastifyReply, doc: string) =>
      reply
        .header('cache-control', 'no-cache')
        .header('content-security-policy', HTML_CSP)
        .header('x-content-type-options', 'nosniff')
        .header('x-frame-options', 'DENY')
        .header('referrer-policy', 'strict-origin-when-cross-origin')
        .type('text/html; charset=utf-8')
        .send(doc);
    const html = (doc: string | { toString(): string }) => (_req: unknown, reply: FastifyReply) => sendHtml(reply, String(doc));
    // Hashed bundles never change; fonts and landing media keep their names, so they get a month (and a day of
    // stale-while-revalidate) rather than forever; everything else (manifest, icons, the site bridge) an hour.
    const assetHeaders = (res: FastifyReply, path: string) => {
      const rel = path.replaceAll('\\', '/');
      res.header('cache-control', /\/assets\//.test(rel) ? 'public, max-age=31536000, immutable'
        : /\/(fonts|media)\//.test(rel) ? 'public, max-age=2592000, stale-while-revalidate=86400' : 'public, max-age=3600');
    };
    // preCompressed: a request that accepts br (or gzip) gets the build's .br (.gz) file when there is one.
    void app.register(fastifyStatic, { root: web, prefix: '/', wildcard: false, index: false, preCompressed: true, globIgnore: ['**/index.html'], setHeaders: assetHeaders });
    const landing = opts.landingDist ? resolve(opts.landingDist) : null;
    if (landing && existsSync(resolve(landing, 'index.html'))) {
      void app.register(fastifyStatic, { root: landing, prefix: '/site/', decorateReply: false, wildcard: false, index: false, preCompressed: true, globIgnore: ['**/*.html'], setHeaders: assetHeaders });
      const landingFile = readFileSync(resolve(landing, 'index.html'), 'utf8');
      const inlineRadar = async () => {
        if (!edge.tracker) return '';
        try {
          if (radarCache) {
            if (Date.now() - radarCache.at >= RADAR_FRESH_MS) void rebuildRadar(true).catch(() => undefined);
            const body = current(radarCache.body);
            if (!body.rows.length) return '';
            const payload = { rows: body.rows.slice(0, 24), totals: body.totals };
            return `<script id="eko-radar" type="application/json">${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>`;
          }
          if (!edge.tracker.coins.size) return '';
          // Cold cache: wait briefly (at most 150ms) so fast builds & first-paint checks get live rows without ever stalling "/".
          const body = await Promise.race([
            rebuildRadar(false).then(b => current(b)),
            new Promise<null>(r => setTimeout(() => r(null), 150)),
          ]);
          if (!body?.rows.length) return '';
          const payload = { rows: body.rows.slice(0, 24), totals: body.totals };
          return `<script id="eko-radar" type="application/json">${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>`;
        } catch {
          return '';
        }
      };
      // Warm radarCache and pairsCache once tracked coins are present so the first Radar/Pairs/Landing visitors get instant responses.
      const warmTimer = setInterval(() => {
        if (radarCache) { clearInterval(warmTimer); return; }
        if (edge.tracker.coins.size > 0) {
          clearInterval(warmTimer);
          void rebuildRadar(true)
            .then(() => rebuildPairs('new', true))
            .then(() => rebuildPairs('near_grad', true))
            .then(() => rebuildPairs('migrated', true))
            .catch(() => undefined);
        }
      }, 1000);
      warmTimer.unref();
      app.addHook('onClose', async () => clearInterval(warmTimer));
      app.get('/', async (_req, reply) => {
        const script = await inlineRadar();
        const doc = script && landingFile.includes('<!--eko:head-->')
          ? landingFile.replace('<!--eko:head-->', `<!--eko:head-->${script}`)
          : landingFile;
        return sendHtml(reply, doc);
      });
      for (const [slug, page] of [['docs', 'docs.html'], ['whitepaper', 'whitepaper.html']] as const) {
        const file = resolve(landing, page);
        if (existsSync(file)) {
          const serve = html(readFileSync(file, 'utf8'));
          app.get(`/site/${page}`, serve);
          app.get(`/${slug}`, serve);
          app.get(`/${slug}/`, (_req, reply) => reply.redirect(`/${slug}`, 301));
        }
      }
    } else app.get('/', html(shell));
    app.get('/index.html', html(shell));
    // Paths people and checkers guess for the product: they land on Radar rather than a "Page not found".
    for (const path of ['/terminal', '/app']) app.get(path, (_req, reply) => reply.redirect('/radar', 301));
    // Client-side routes (/radar, /coin/0x…) get the terminal shell; API and asset paths stay 404.
    // A guessed /api/… path gets JSON that names the real API instead of the terminal's page.
    app.setNotFoundHandler((req, reply) => req.method === 'GET' && !['/v1', '/v2', '/api', '/site/', '/assets/', '/health'].some(prefix => req.url.startsWith(prefix))
      ? html(shell)(req, reply)
      : fail(reply, 404, 'not_found', req.url.startsWith('/api') ? "EKO's public API is under /v1: /v1/radar, /v1/coins/:address, /v1/config." : 'Not found.'));
  }
  return app;
}
