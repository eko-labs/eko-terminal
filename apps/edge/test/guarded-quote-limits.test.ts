import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  keccak256,
  parseAbi,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { loadRegistry } from '@eko/chain';
import type { FastifyInstance } from 'fastify';
import { AccountStore } from '../src/accounts.js';
import type { Assessment } from '../src/assess.js';
import { robinhoodAddresses, robinhoodChain } from '../src/chains/robinhood/index.js';
import {
  loadRobinhoodTradeAddresses,
  MULTICALL3,
  PONS_CURVE_ABI,
  ponsBuyOut,
  readPonsCurve,
  robinhoodQuote,
  type PonsCurveState,
  type RobinhoodRoute,
} from '../src/chains/robinhood/trade.js';
import { HistoryStore } from '../src/history.js';
import { buildServer } from '../src/server.js';
import { Edge } from '../src/service.js';
import { Tracker, type CoinState, type Rpc } from '../src/tracker.js';
import {
  ANON_QUOTES_PER_IP_MIN,
  ANON_RPC_IN_FLIGHT,
  ANON_RPC_PER_MIN,
  TRADE_RPC_IN_FLIGHT,
  TRADE_RPC_PER_MIN,
  Trading,
  tradeRpc,
} from '../src/trade.js';

const A = (n: number) => getAddress(`0x${keccak256(toHex(`guarded-quote-limits-${n}`)).slice(26)}`);
const lc = (s: string) => s.toLowerCase();
const word = (n: bigint) => encodeAbiParameters([{ type: 'uint256' }], [n]);

const multicall3Abi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);

const rhRegistry = loadRegistry();
const rhAddrs = robinhoodAddresses(rhRegistry);
const tradeAddrs = loadRobinhoodTradeAddresses();

const TOKEN = A(1);
const CURVE = A(2);
const WALLET = A(3);
const NOW = 1_800_000_000;

const CURVE_STATE: PonsCurveState = {
  quoteReserve: 1_680_580_020_849_616_636n,
  tokenReserve: 999_654_868_651_048_584_023_665_341n,
  sellable: 713_940_582_936_762_869_737_951_056n,
  realQuote: 580_020_849_616_636n,
  feeBps: 100n,
  creatorTaxBps: 100n,
  snipeTaxBps: 0n,
  graduated: false,
  readyToGraduate: false,
};

function curveSelectors(s: PonsCurveState, token: Address = TOKEN): Record<string, Hex> {
  const byName: Record<string, Hex> = {
    graduated: word(s.graduated ? 1n : 0n),
    readyToGraduate: word(s.readyToGraduate ? 1n : 0n),
    token: encodeAbiParameters([{ type: 'address' }], [token]),
    pairToken: encodeAbiParameters([{ type: 'address' }], [zeroAddress]),
    getReserves: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [s.quoteReserve, s.tokenReserve]),
    sellableTokens: word(s.sellable),
    realQuoteReserve: word(s.realQuote),
    feeBps: word(s.feeBps),
    creatorTaxBps: word(s.creatorTaxBps),
    currentSnipeTaxBps: word(s.snipeTaxBps),
  };
  const out: Record<string, Hex> = {};
  for (const f of PONS_CURVE_ABI) {
    if (f.type === 'function' && f.name in byName) out[toFunctionSelector(f)] = byName[f.name]!;
  }
  return out;
}

/** Multicall3-capable RPC mock that handles Pons curve reads, eth_gasPrice, and swap simulation eth_calls. */
function makeMulticallRpc(opts: { state?: PonsCurveState; delayMs?: number; onCall?: (method: string, to?: string) => void } = {}) {
  const selectors = curveSelectors(opts.state ?? CURVE_STATE);
  const calls: { method: string; to?: string; data?: Hex }[] = [];
  const rpc: Rpc = {
    async request({ method, params }) {
      const target = method === 'eth_call' ? (params[0] as { to: string; data: Hex }) : undefined;
      calls.push({ method, ...(target ? { to: target.to, data: target.data } : {}) });
      opts.onCall?.(method, target?.to);
      if (opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs));
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_call' && target) {
        if (lc(target.to) === lc(MULTICALL3)) {
          const { args: [subcalls] } = decodeFunctionData({ abi: multicall3Abi, data: target.data });
          const result = subcalls.map(c => {
            const ans = lc(c.target) === lc(CURVE) ? selectors[c.callData.slice(0, 10)] : undefined;
            if (!ans) return { success: false, returnData: '0x' as Hex };
            return { success: true, returnData: ans };
          });
          return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result });
        }
        // Order simulation eth_call directly to the curve (buy/sell) succeeds with empty return data.
        if (lc(target.to) === lc(CURVE)) return '0x';
      }
      throw new Error(`unexpected rpc call ${method} ${target?.to ?? ''}`);
    },
  };
  return { rpc, calls };
}

function makeCoin(): CoinState {
  return {
    token: TOKEN,
    launchpad: 'pons',
    key: null,
    poolId: `0x${'0'.repeat(64)}` as Hex,
    manager: rhAddrs.poolManager,
    launcher: A(90),
    creator: A(91),
    symbol: 'PONS',
    name: 'Pons Sample',
    decimals: 18,
    supply: 10n ** 27n,
    graduated: false,
    quote: zeroAddress,
    flipped: false,
    ts: NOW - 600,
    block: 1_000,
    tx: `0x${'11'.repeat(32)}` as Hex,
    trades: [{ side: 'buy', priceHype: 1.68e-9, hype: 0.1, tokens: 5e7, ts: NOW - 60, block: 1_001, tx: `0x${'22'.repeat(32)}` as Hex, maker: A(92) }],
    flows: [],
    netHype: 0.1,
    sqrtPriceX96: null,
    curve: { address: CURVE, graduationThreshold: 10n ** 19n, realQuoteReserve: CURVE_STATE.realQuote, realTokenReserve: CURVE_STATE.sellable },
  } as unknown as CoinState;
}

function makeAssessment(): Assessment {
  return {
    block: 9_000_000,
    key: null,
    config: null,
    currentBuyFeePips: null,
    antiSnipe: null,
    probe: { exitCostPct: 2.0 },
    verdict: {
      coin: TOKEN.toLowerCase(),
      level: 'clear',
      reasons: [],
      playbooks: [],
      schemaVersion: 'verdict-1',
      asOfBlock: 9_000_000,
      receipt: { id: 'ok:1', hash: `0x${'0'.repeat(64)}`, status: 'pending' },
    },
  } as unknown as Assessment;
}

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(a => a.close())); });

function buildRig(opts: {
  rpc?: Rpc;
  tradeRpcLimits?: { perMin?: number; inFlight?: number };
  anonLimits?: { perIpPerMin?: number; perMin?: number; rpcPerMin?: number; rpcInFlight?: number };
} = {}) {
  const store = new HistoryStore(':memory:');
  const accounts = new AccountStore(store.db);
  const chain = robinhoodChain(rhRegistry, { moreLaunchpads: true });
  const rawRpc = opts.rpc ?? makeMulticallRpc().rpc;
  const boundedTradeRpc = tradeRpc(rawRpc, opts.tradeRpcLimits);
  const tracker = new Tracker(rawRpc, chain);
  const coin = makeCoin();
  tracker.coins.set(lc(TOKEN), coin);
  const assessment = makeAssessment();
  const edge = new Edge(tracker, rawRpc, chain, { latest: 3000, get: async () => 3000 }, { now: () => NOW * 1000 });
  const trading = new Trading({
    db: store.db,
    rpc: boundedTradeRpc,
    chain,
    coin: a => tracker.coin(a),
    assess: async () => assessment,
    hypeUsd: () => 3000,
    maxTradeUsd: 1000,
    now: () => NOW * 1000,
    ...(opts.anonLimits ? { anonLimits: opts.anonLimits } : {}),
  });
  const app = buildServer(edge, { rpc: rawRpc, store, accounts, trading });
  apps.push(app);
  return { app, trading, edge, store };
}

describe('readPonsCurve Multicall3 batching', () => {
  it('batches all 10 Pons curve getters into a single Multicall3 aggregate3 eth_call', async () => {
    const { rpc, calls } = makeMulticallRpc();
    const route: Extract<RobinhoodRoute, { kind: 'curve' }> = { kind: 'curve', curve: CURVE, token: TOKEN };
    const state = await readPonsCurve(rpc, route);
    expect(state).toEqual(CURVE_STATE);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('eth_call');
    expect(lc(calls[0]!.to!)).toBe(lc(MULTICALL3));

    // A full robinhoodQuote on a curve also costs just 1 eth_call.
    calls.length = 0;
    const q = await robinhoodQuote(rpc, route, 'buy', 5n * 10n ** 14n, tradeAddrs);
    expect(q.expectedOut).toBe(ponsBuyOut(CURVE_STATE, 5n * 10n ** 14n).tokens);
    expect(calls).toHaveLength(1);
    expect(lc(calls[0]!.to!)).toBe(lc(MULTICALL3));
  });

  it('returns graduated curve state in one Multicall3 eth_call even when reserve getters fail', async () => {
    const gradState: PonsCurveState = { ...CURVE_STATE, graduated: true };
    const selectors = curveSelectors(gradState);
    // Simulate a graduated curve whose getReserves reverts.
    delete selectors[toFunctionSelector('getReserves()')];
    const calls: string[] = [];
    const rpc: Rpc = {
      async request({ method, params }) {
        const { to, data } = params[0] as { to: string; data: Hex };
        calls.push(`${method}:${to}`);
        const { args: [subcalls] } = decodeFunctionData({ abi: multicall3Abi, data });
        const result = subcalls.map(c => {
          const ans = selectors[c.callData.slice(0, 10)];
          return ans ? { success: true, returnData: ans } : { success: false, returnData: '0x' as Hex };
        });
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result });
      },
    };
    const state = await readPonsCurve(rpc, { kind: 'curve', curve: CURVE, token: TOKEN });
    expect(state.graduated).toBe(true);
    expect(state.quoteReserve).toBe(0n);
    expect(calls).toHaveLength(1);
  });

  it('does not fan out into 10 direct calls when Multicall3 fails with a structured 429 rate limit', async () => {
    let attempts = 0;
    const rateLimitedRpc: Rpc = {
      async request() {
        attempts++;
        throw Object.assign(new Error('Trading is busy right now. Try again in a moment.'), { code: 'rate_limited', status: 429 });
      },
    };
    await expect(readPonsCurve(rateLimitedRpc, { kind: 'curve', curve: CURVE, token: TOKEN })).rejects.toMatchObject({ status: 429 });
    expect(attempts).toBe(1);
  });
});

describe('guarded_quote and anonymous quote limits (RPC starvation protection)', () => {
  it('rate-limits 40 anonymous guarded_quote calls from 1 IP and preserves tradeRpc for signed-in quote + order simulation', async () => {
    const { rpc, calls } = makeMulticallRpc();
    const { app, trading } = buildRig({ rpc });
    expect(ANON_RPC_PER_MIN).toBeLessThan(TRADE_RPC_PER_MIN);
    expect(ANON_RPC_IN_FLIGHT).toBeLessThan(TRADE_RPC_IN_FLIGHT);

    // Send 40 distinct guarded_quote calls from 1 IP in two 20-call MCP batches (each unique amountUsd misses anonShared cache).
    const makeBatch = (offset: number) => Array.from({ length: 20 }, (_, i) => ({
      jsonrpc: '2.0',
      id: offset + i + 1,
      method: 'tools/call',
      params: { name: 'guarded_quote', arguments: { coin: TOKEN, amountUsd: offset + i + 1 } },
    }));

    const batch1 = (await app.inject({
      method: 'POST', url: '/mcp', remoteAddress: '198.51.100.10',
      headers: { 'content-type': 'application/json' },
      payload: makeBatch(0) as never,
    })).json() as { result: { isError?: boolean; content: { text: string }[] } }[];

    const batch2 = (await app.inject({
      method: 'POST', url: '/mcp', remoteAddress: '198.51.100.10',
      headers: { 'content-type': 'application/json' },
      payload: makeBatch(20) as never,
    })).json() as { result: { isError?: boolean; content: { text: string }[] } }[];

    const all = [...batch1, ...batch2];
    const ok = all.filter(r => !r.result.isError);
    const errs = all.filter(r => r.result.isError);
    // At most ANON_QUOTES_PER_IP_MIN (20) pass the per-IP cap; batch 2 (all 20 entries) is completely rejected.
    expect(ok.length).toBeLessThanOrEqual(ANON_QUOTES_PER_IP_MIN);
    expect(batch2.every(r => r.result.isError && /Too many quotes/i.test(r.result.content[0]!.text))).toBe(true);
    expect(errs.length).toBeGreaterThanOrEqual(20);
    // Because readPonsCurve uses 1 Multicall3 call + 1 eth_gasPrice = 2 RPC calls per quote, total calls are tiny.
    expect(calls.length).toBeLessThanOrEqual(ANON_QUOTES_PER_IP_MIN * 2);

    // A signed-in wallet can immediately quote and simulate an order on the same shared tradeRpc.
    const signedQuote = await trading.quote({ coin: TOKEN, side: 'buy', amountUsd: 25, slippageBps: 100 }, WALLET);
    expect(signedQuote.account).toBe(WALLET);
    expect(signedQuote.guard.decision).toBe('allow');
    const order = await trading.order('acct_signed', WALLET, { quoteId: signedQuote.id, idempotencyKey: 'idem-after-flood', acknowledged: [] });
    expect(order.order.status).toBe('awaiting_signature');
    expect(order.tx.to).toBe(CURVE);
  });

  it('shares one per-IP anonymous quote cap across POST /v1/trade/quote and MCP guarded_quote', async () => {
    const { rpc } = makeMulticallRpc();
    const { app } = buildRig({ rpc, anonLimits: { perIpPerMin: 6 } });
    const ip = '198.51.100.20';

    // 4 calls via POST /v1/trade/quote
    for (let i = 1; i <= 4; i++) {
      const res = await app.inject({
        method: 'POST', url: '/v1/trade/quote', remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: { coin: TOKEN, side: 'buy', amountUsd: i, slippageBps: 100 },
      });
      expect(res.statusCode).toBe(200);
    }

    // 2 calls via MCP guarded_quote from the same IP succeed (4 + 2 = 6).
    for (let i = 5; i <= 6; i++) {
      const res = (await app.inject({
        method: 'POST', url: '/mcp', remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: { jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'guarded_quote', arguments: { coin: TOKEN, amountUsd: i } } },
      })).json();
      expect(res.result.isError).toBeUndefined();
    }

    // 7th call via MCP guarded_quote from the same IP is rate-limited.
    const blockedMcp = (await app.inject({
      method: 'POST', url: '/mcp', remoteAddress: ip,
      headers: { 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'guarded_quote', arguments: { coin: TOKEN, amountUsd: 7 } } },
    })).json();
    expect(blockedMcp.result.isError).toBe(true);
    expect(blockedMcp.result.content[0].text).toMatch(/Too many quotes/i);

    // 8th call via POST /v1/trade/quote from the same IP is also rate-limited (429).
    const blockedRest = await app.inject({
      method: 'POST', url: '/v1/trade/quote', remoteAddress: ip,
      headers: { 'content-type': 'application/json' },
      payload: { coin: TOKEN, side: 'buy', amountUsd: 8, slippageBps: 100 },
    });
    expect(blockedRest.statusCode).toBe(429);

    // Another IP is unaffected.
    const otherIp = await app.inject({
      method: 'POST', url: '/v1/trade/quote', remoteAddress: '198.51.100.21',
      headers: { 'content-type': 'application/json' },
      payload: { coin: TOKEN, side: 'buy', amountUsd: 9, slippageBps: 100 },
    });
    expect(otherIp.statusCode).toBe(200);
  });

  it('caps anonymous RPC sub-budget (perMin and inFlight) so multi-IP anonymous floods cannot starve signed-in wallets', async () => {
    const { rpc } = makeMulticallRpc({ delayMs: 25 });
    const { trading } = buildRig({
      rpc,
      tradeRpcLimits: { perMin: 20, inFlight: 5 },
      anonLimits: { perIpPerMin: 20, perMin: 50, rpcPerMin: 6, rpcInFlight: 2 },
    });

    // Launch 6 concurrent anonymous quotes across different IPs — anonRpc caps inFlight at 2 and perMin at 6.
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => trading.quote({ coin: TOKEN, side: 'buy', amountUsd: i + 1, slippageBps: 100 }, null, `203.0.113.${i + 1}`)),
    );
    expect(results.some(r => r.status === 'rejected' && (r.reason as { status?: number }).status === 429)).toBe(true);

    // Exhaust any remaining anonymous RPC budget from fresh IPs.
    for (let i = 10; i < 20; i++) {
      await trading.quote({ coin: TOKEN, side: 'buy', amountUsd: i, slippageBps: 100 }, null, `203.0.113.${i}`).catch(() => undefined);
    }
    await expect(trading.quote({ coin: TOKEN, side: 'buy', amountUsd: 99, slippageBps: 100 }, null, '203.0.113.99')).rejects.toMatchObject({ status: 429 });

    // Even with anonRpc completely exhausted, signed-in quote + order simulation still succeed on tradeRpc!
    const signedQuote = await trading.quote({ coin: TOKEN, side: 'buy', amountUsd: 10, slippageBps: 100 }, WALLET);
    expect(signedQuote.guard.decision).toBe('allow');
    const order = await trading.order('acct_vip', WALLET, { quoteId: signedQuote.id, idempotencyKey: 'idem-vip-1', acknowledged: [] });
    expect(order.order.status).toBe('awaiting_signature');
  });

  it('sanitizes unexpected non-status errors in MCP guarded_quote instead of leaking internal error messages', async () => {
    const failingRpc: Rpc = {
      async request({ method }) {
        if (method === 'eth_gasPrice') throw new Error('ECONNREFUSED https://internal-secret-rpc.example/key123');
        return makeMulticallRpc().rpc.request({ method, params: [] });
      },
    };
    const { rpc: curveRpc } = makeMulticallRpc();
    const hybridRpc: Rpc = {
      async request(input) {
        if (input.method === 'eth_gasPrice') return failingRpc.request(input);
        return curveRpc.request(input);
      },
    };
    const { app } = buildRig({ rpc: hybridRpc });
    const res = (await app.inject({
      method: 'POST', url: '/mcp', remoteAddress: '198.51.100.30',
      headers: { 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'guarded_quote', arguments: { coin: TOKEN, amountUsd: 10 } } },
    })).json();
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toBe('The tool failed; try again.');
    expect(res.result.content[0].text).not.toContain('internal-secret-rpc');
  });
});

describe('MCP watch integer validation', () => {
  it('rejects fractional waitSec (e.g. 0.001) and fractional limit while allowing integer waitSec', async () => {
    const { app } = buildRig();
    const callWatch = async (args: Record<string, unknown>) =>
      (await app.inject({
        method: 'POST', url: '/mcp', remoteAddress: '198.51.100.40',
        headers: { 'content-type': 'application/json' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'watch', arguments: args } },
      })).json().result;

    const fracWait = await callWatch({ waitSec: 0.001 });
    expect(fracWait.isError).toBe(true);
    expect(fracWait.content[0].text).toBe('waitSec must be an integer.');

    const fracWaitMid = await callWatch({ waitSec: 1.5 });
    expect(fracWaitMid.isError).toBe(true);
    expect(fracWaitMid.content[0].text).toBe('waitSec must be an integer.');

    const fracLimit = await callWatch({ waitSec: 0, limit: 2.5 });
    expect(fracLimit.isError).toBe(true);
    expect(fracLimit.content[0].text).toBe('limit must be an integer.');

    const valid = await callWatch({ waitSec: 0, limit: 10 });
    expect(valid.isError).toBeUndefined();
    expect(valid.structuredContent.events).toEqual([]);
  });
});
