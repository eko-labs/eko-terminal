import { decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { v4PoolId, type V4PoolKey } from '@eko/chain';
import { compactFlows, type CoinState, type RawLog, type Rpc } from '../../tracker.js';
import { swapAbi, SWAP_TOPIC, TRANSFER_TOPIC } from '../logs.js';
import { tradeFromSwap } from '../../market.js';
import { openPriceAt } from '../../graduation.js';
import type { RobinhoodAddresses } from './addresses.js';
import { applyRobinhoodEvent, CURVE_BUY_TOPIC, CURVE_SELL_TOPIC, decodeRobinhoodLog, INITIALIZE_TOPIC, quotedSwapTrade, TOKEN_LAUNCHED_TOPIC, universalPoolCoin, type PricedQuote, type RobinhoodCoinState } from './events.js';
import { ponsCurveReadAbi } from './probe.js';

const erc20MetaAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
]);
const managerAbi = parseAbi(['function extsload(bytes32 slot) view returns (bytes32)']);
const multicallAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);

const POOLS_SLOT = 6n;
const RATE_LIMITED = /quota|rate.?limit|too many requests|429/i;
const SPAN_ERROR = /limit|too many|exceed|range|block range|not supported|more than/i;
/** Robinhood RPC allows up to 10,000,000 blocks per eth_getLogs call when an address filter is set. */
export const MAX_ADDR_LOG_SPAN = 9_900_000n;
const DAY_BLOCKS = 847_000n;
const KEEP_BLOCKS = 882_000n;
const RECENT_TRANSFER_BLOCKS = 70_000n;
const CURVE_SCAN_BLOCKS = 29_000n;
const DISCOVER_PIN_SEC = 3_600;
const MAX_SWAP_LOGS = 5_000;
const MAX_TRANSFER_LOGS = 20_000;
const MAX_PARTIAL_TRANSFER_LOGS = 10_000;

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const hex = (n: bigint | number) => `0x${n.toString(16)}`;
const topicAddr = (a: Address) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}` as Hex;

/**
 * Bounded eth_getLogs over an arbitrary block range with automatic span halving on range/result limits.
 * Persists any reduced span across sibling chunks and enforces `maxCalls` + `maxLogs` so discovery stays sub-second
 * and never spams the RPC on ultra-high-volume tokens (>10k logs).
 */
export async function logsSpan(
  rpc: Rpc,
  filter: { address?: Address | Address[]; topics: (Hex | Hex[] | null)[] },
  from: bigint,
  to: bigint,
  opts: { maxSpan?: bigint; maxLogs?: number; minSpan?: bigint; maxCalls?: number; capOnResultLimit?: boolean } = {},
): Promise<{ logs: RawLog[]; capped: boolean }> {
  if (to < from) return { logs: [], capped: false };
  let curMaxSpan = opts.maxSpan ?? MAX_ADDR_LOG_SPAN;
  const maxLogs = opts.maxLogs ?? 20_000;
  const minSpan = opts.minSpan ?? 500n;
  const maxCalls = opts.maxCalls ?? 12;
  const out: RawLog[] = [];
  let capped = false;
  let calls = 0;

  const fetchRange = async (a: bigint, b: bigint): Promise<void> => {
    if (b < a || capped) return;
    if (calls >= maxCalls) { capped = true; return; }
    if (b - a + 1n > curMaxSpan) {
      for (let x = a; x <= b && !capped; ) {
        const step = curMaxSpan;
        const y = x + step - 1n < b ? x + step - 1n : b;
        await fetchRange(x, y);
        x = y + 1n;
      }
      return;
    }
    for (let attempt = 0; ; attempt++) {
      if (calls >= maxCalls) { capped = true; return; }
      calls++;
      try {
        const res = await rpc.request({
          method: 'eth_getLogs',
          params: [{ ...filter, fromBlock: hex(a), toBlock: hex(b) }],
        }) as RawLog[];
        if (out.length + res.length > maxLogs) {
          out.push(...res.slice(0, Math.max(0, maxLogs - out.length)));
          capped = true;
        } else {
          out.push(...res);
        }
        return;
      } catch (error) {
        const msg = String((error as Error).message);
        if (RATE_LIMITED.test(msg) && attempt < 2) {
          await new Promise(r => setTimeout(r, 250 * 2 ** attempt));
          continue;
        }
        if (opts.capOnResultLimit && /exceeds limit of \d+|more than \d+ results|too many results/i.test(msg)) {
          capped = true;
          return;
        }
        if (SPAN_ERROR.test(msg) && b - a >= minSpan * 2n && calls < maxCalls) {
          const mid = (a + b) / 2n;
          const nextSpan = mid - a + 1n;
          if (nextSpan < curMaxSpan) curMaxSpan = nextSpan;
          await fetchRange(a, mid);
          if (!capped) await fetchRange(mid + 1n, b);
          return;
        }
        throw error;
      }
    }
  };

  await fetchRange(from, to);
  return { logs: out, capped };
}

/**
 * Keyless timestamp hint from DexScreener for tokens older than the 12-day on-chain scan window.
 * Untrusted hint only: callers always verify the actual PoolManager Initialize log on-chain.
 */
async function dexScreenerCreatedHintMs(path: string, fetchFn: typeof globalThis.fetch = globalThis.fetch): Promise<number | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2_500);
  try {
    const res = await fetchFn(`https://api.dexscreener.com/${path}`, { signal: ac.signal, redirect: 'error' });
    if (!res.ok) return null;
    const body = await res.json() as unknown;
    const pairs: unknown[] = Array.isArray(body)
      ? body
      : body && typeof body === 'object' && Array.isArray((body as { pairs?: unknown[] }).pairs)
        ? (body as { pairs: unknown[] }).pairs
        : body && typeof body === 'object' && (body as { pair?: unknown }).pair
          ? [(body as { pair: unknown }).pair]
          : [];
    let best: number | null = null;
    for (const item of pairs) {
      if (!item || typeof item !== 'object') continue;
      const p = item as { chainId?: unknown; pairCreatedAt?: unknown };
      if (p.chainId !== 'robinhood' || typeof p.pairCreatedAt !== 'number' || !Number.isFinite(p.pairCreatedAt) || p.pairCreatedAt <= 0) continue;
      if (best === null || p.pairCreatedAt < best) best = p.pairCreatedAt;
    }
    return best;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readMulticall(rpc: Rpc, multicall3: Address, calls: { target: Address; data: Hex }[]) {
  const data = encodeFunctionData({
    abi: multicallAbi,
    functionName: 'aggregate3',
    args: [calls.map(c => ({ target: c.target, allowFailure: true, callData: c.data }))],
  });
  const out = await rpc.request({ method: 'eth_call', params: [{ to: multicall3, data }, 'latest'] }) as Hex;
  const results = decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: out });
  return <T>(i: number, read: (d: Hex) => T): T | null => {
    const r = results[i];
    if (!r?.success || !r.returnData || r.returnData === '0x') return null;
    try { return read(r.returnData); } catch { return null; }
  };
}

/** Find a pool's Initialize log on PoolManager by poolId (12-day fast scan, then DexScreener timestamp hint). */
export async function findInitLogByPoolId(
  rpc: Rpc,
  poolManager: Address,
  poolId: Hex,
  to: bigint,
  blockTimeSec: number,
  fetchFn?: typeof globalThis.fetch,
): Promise<RawLog | null> {
  const from12d = to > MAX_ADDR_LOG_SPAN ? to - MAX_ADDR_LOG_SPAN : 0n;
  const recent = await logsSpan(rpc, { address: poolManager, topics: [INITIALIZE_TOPIC, poolId] }, from12d, to, { maxLogs: 5 });
  if (recent.logs[0]) return recent.logs[0];
  const createdMs = await dexScreenerCreatedHintMs(`latest/dex/pairs/robinhood/${poolId}`, fetchFn);
  if (createdMs === null) return null;
  const ageSec = Math.max(0, (Date.now() - createdMs) / 1000);
  const est = to > BigInt(Math.round(ageSec / blockTimeSec)) ? to - BigInt(Math.round(ageSec / blockTimeSec)) : 0n;
  const lo = est > 4_500_000n ? est - 4_500_000n : 0n;
  const hi = est + 4_500_000n < to ? est + 4_500_000n : to;
  const hinted = await logsSpan(rpc, { address: poolManager, topics: [INITIALIZE_TOPIC, poolId] }, lo, hi, { maxLogs: 5 });
  return hinted.logs[0] ?? null;
}

export interface DiscoverDeps {
  rpc: Rpc;
  archiveRpc: Rpc;
  addrs: RobinhoodAddresses;
  nowSec: number;
  headTs: number;
  blockTimeSec: number;
  maxTrades: number;
  maxFlows: number;
  quoteOf: (token: Address) => PricedQuote | null;
  ensureQuotes?: (tokens: Address[], rpc: Rpc) => Promise<void>;
  deployBlockFn: (rpc: Rpc, token: Address, hi: bigint) => Promise<bigint | null>;
  fetch?: typeof globalThis.fetch;
}

type DecodedPoolInit = {
  log: RawLog;
  kind: 'graduated' | 'pool_init';
  key: V4PoolKey;
  poolId: Hex;
  sqrtPriceX96: bigint;
  tick: number;
  block: number;
};

/**
 * On-demand discovery for any Robinhood Chain contract address: finds its Uniswap v4 pool (or Pons bonding curve)
 * directly from on-chain logs, hydrates metadata + recent swaps/transfers, and returns a live CoinState ready for
 * charting, probing, and WebSocket updates.
 */
export async function discoverRobinhoodCoin(rawAddress: Address, to: bigint, deps: DiscoverDeps): Promise<CoinState | null> {
  const { rpc, archiveRpc, addrs, nowSec, headTs, blockTimeSec, quoteOf } = deps;
  const token = getAddress(rawAddress);
  if (token === zeroAddress || same(token, addrs.weth) || same(token, addrs.usdg)) return null;

  const tTopic = topicAddr(token);
  const scanRange = async (from: bigint, hi: bigint) => {
    const [asC1, asC0, ponsLaunch] = await Promise.all([
      logsSpan(rpc, { address: addrs.poolManager, topics: [INITIALIZE_TOPIC, null, null, tTopic] }, from, hi, { maxLogs: 50 }),
      logsSpan(rpc, { address: addrs.poolManager, topics: [INITIALIZE_TOPIC, null, tTopic] }, from, hi, { maxLogs: 50 }),
      logsSpan(rpc, { address: addrs.factory, topics: [TOKEN_LAUNCHED_TOPIC, tTopic] }, from, hi, { maxLogs: 5 }),
    ]);
    return { initLogs: [...asC1.logs, ...asC0.logs], ponsLogs: ponsLaunch.logs };
  };

  // Step 1: fast 12-day on-chain scan (~75ms on Robinhood public RPC).
  const from12d = to > MAX_ADDR_LOG_SPAN ? to - MAX_ADDR_LOG_SPAN : 0n;
  let { initLogs, ponsLogs } = await scanRange(from12d, to);

  // Step 2: if older than 12 days, use DexScreener pairCreatedAt purely as a block-window hint, verified on-chain.
  if (!initLogs.length && !ponsLogs.length) {
    const createdMs = await dexScreenerCreatedHintMs(`tokens/v1/robinhood/${token.toLowerCase()}`, deps.fetch);
    if (createdMs !== null) {
      const ageSec = Math.max(0, (Date.now() - createdMs) / 1000);
      const est = to > BigInt(Math.round(ageSec / blockTimeSec)) ? to - BigInt(Math.round(ageSec / blockTimeSec)) : 0n;
      const lo = est > 4_500_000n ? est - 4_500_000n : 0n;
      const hi = est + 4_500_000n < to ? est + 4_500_000n : to;
      ({ initLogs, ponsLogs } = await scanRange(lo, hi));
    }
  }

  // Step 3: fallback to archive deployBlock binary search if DexScreener had no hint.
  if (!initLogs.length && !ponsLogs.length) {
    const deployed = await deps.deployBlockFn(archiveRpc, token, to).catch(() => null);
    if (deployed !== null) {
      const hi = deployed + 100_000n < to ? deployed + 100_000n : to;
      ({ initLogs, ponsLogs } = await scanRange(deployed, hi));
    }
  }

  const stamp = (l: RawLog) => l.blockTimestamp && BigInt(l.blockTimestamp) > 0n
    ? Number(BigInt(l.blockTimestamp))
    : Math.round(headTs - Number(to - BigInt(l.blockNumber)) * blockTimeSec);

  // Decode and rank any candidate Uniswap v4 pools for this token.
  const decoded: DecodedPoolInit[] = [];
  const seenPools = new Set<string>();
  for (const log of initLogs) {
    const ev = decodeRobinhoodLog(log, addrs, undefined, { quotedPools: true });
    if (!ev || (ev.kind !== 'pool_init' && ev.kind !== 'graduated')) continue;
    const pid = ev.poolId.toLowerCase() as Hex;
    if (seenPools.has(pid)) continue;
    seenPools.add(pid);
    decoded.push({ log, kind: ev.kind, key: ev.key, poolId: pid, sqrtPriceX96: ev.sqrtPriceX96, tick: ev.tick, block: ev.block });
  }

  // Ensure any non-ETH quote tokens on candidate pools are checked/priced once before filtering.
  if (decoded.length && deps.ensureQuotes) {
    const quotesToCheck = [...new Set(decoded.map(d => same(d.key.currency0, token) ? d.key.currency1 : d.key.currency0).filter(q => q !== zeroAddress))];
    if (quotesToCheck.length) await deps.ensureQuotes(quotesToCheck, rpc).catch(() => undefined);
  }

  const supported = decoded.filter(d => {
    const other = same(d.key.currency0, token) ? d.key.currency1 : d.key.currency0;
    if (other === zeroAddress) return d.key.currency0 === zeroAddress;
    return !!quoteOf(other);
  });

  if (supported.length > 0) {
    // Pick the primary pool: most swaps in the last 24h, breaking ties by native-ETH first, then earliest init block.
    // Query one poolId per eth_getLogs call (single value per topic position keeps Robinhood's 10M-block span limit;
    // an array in topics[1] drops it to 100k blocks!). Reuse the winning pool's swaps directly during hydration.
    let chosen = supported[0]!;
    let prefetchedSwaps: { logs: RawLog[]; capped: boolean } | undefined;
    if (supported.length > 1) {
      // Rank native-ETH pools and earliest launches first when capping candidate probes to 6.
      const ordered = [...supported].sort((a, b) => {
        const na = a.key.currency0 === zeroAddress ? 1 : 0, nb = b.key.currency0 === zeroAddress ? 1 : 0;
        if (nb !== na) return nb - na;
        return a.block - b.block;
      });
      const toProbe = ordered.slice(0, 4);
      const recentFrom = to > DAY_BLOCKS ? to - DAY_BLOCKS : 0n;
      const results = await Promise.all(toProbe.map(async s => {
        const fromBlock = BigInt(s.block) > recentFrom ? BigInt(s.block) : recentFrom;
        const res = await logsSpan(rpc, { address: addrs.poolManager, topics: [SWAP_TOPIC, s.poolId] }, fromBlock, to, {
          maxSpan: MAX_ADDR_LOG_SPAN, maxLogs: MAX_SWAP_LOGS, maxCalls: 4, capOnResultLimit: true,
        }).catch(() => ({ logs: [] as RawLog[], capped: false }));
        return { pool: s, res, score: res.capped ? MAX_SWAP_LOGS + 1 : res.logs.length };
      }));
      results.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const na = a.pool.key.currency0 === zeroAddress ? 1 : 0, nb = b.pool.key.currency0 === zeroAddress ? 1 : 0;
        if (nb !== na) return nb - na;
        return a.pool.block - b.pool.block;
      });
      chosen = results[0]!.pool;
      if (results[0]!.score > 0 && !results[0]!.res.capped) prefetchedSwaps = results[0]!.res;
    }
    return hydratePoolCoin(chosen, ponsLogs[0] ?? null, token, to, stamp, deps, prefetchedSwaps);
  }

  // Otherwise, check if it's an ungraduated native-ETH Pons bonding curve coin.
  if (ponsLogs[0]) {
    return hydratePonsCurveCoin(ponsLogs[0], to, stamp, deps);
  }

  return null;
}

async function hydratePoolCoin(
  chosen: DecodedPoolInit,
  ponsLaunchLog: RawLog | null,
  token: Address,
  to: bigint,
  stamp: (l: RawLog) => number,
  deps: DiscoverDeps,
  prefetchedSwaps?: { logs: RawLog[]; capped: boolean },
): Promise<CoinState | null> {
  const { rpc, addrs, nowSec, quoteOf, maxTrades, maxFlows } = deps;
  const initTs = stamp(chosen.log);
  const initBlock = BigInt(chosen.block);
  const isRecent = to >= initBlock && to - initBlock <= KEEP_BLOCKS;

  let coin: RobinhoodCoinState | null = null;
  if (chosen.kind === 'graduated') {
    const launchEv = ponsLaunchLog ? decodeRobinhoodLog(ponsLaunchLog, addrs) : null;
    if (launchEv?.kind === 'launch') {
      const base = applyRobinhoodEvent(undefined, launchEv, { addrs, ts: stamp(ponsLaunchLog!) });
      if (base) {
        coin = {
          ...base,
          key: chosen.key,
          poolId: chosen.poolId,
          manager: addrs.poolManager,
          flipped: false,
          graduated: true,
          graduatedTs: initTs,
          sqrtPriceX96: chosen.sqrtPriceX96,
        };
      }
    }
    if (!coin) {
      coin = {
        launchpad: 'pons',
        key: chosen.key,
        poolId: chosen.poolId,
        flipped: false,
        supplyFromMints: true,
        supply: 0n,
        launcher: addrs.factory,
        manager: addrs.poolManager,
        token,
        creator: token,
        quote: zeroAddress,
        configId: 0n,
        firstBuyIn: 0n,
        firstBuyOut: 0n,
        feeRecipient: token,
        feeLocked: false,
        block: chosen.block,
        ts: initTs,
        tx: chosen.log.transactionHash,
        trades: [],
        netHype: 0,
        sqrtPriceX96: chosen.sqrtPriceX96,
        graduated: true,
        graduatedTs: initTs,
        name: null,
        symbol: null,
        flows: [],
      };
    }
  } else {
    coin = universalPoolCoin(
      { kind: 'pool_init', block: chosen.block, tx: chosen.log.transactionHash, logIndex: Number(BigInt(chosen.log.logIndex)), ts: initTs, token: chosen.key.currency1, key: chosen.key, poolId: chosen.poolId, sqrtPriceX96: chosen.sqrtPriceX96, tick: chosen.tick },
      addrs,
      initTs,
      quoteOf,
    );
  }
  if (!coin) return null;

  const swapFrom = isRecent ? initBlock : (to > DAY_BLOCKS ? to - DAY_BLOCKS : 0n);
  const transferFrom = isRecent ? (initBlock > 20n ? initBlock - 20n : 0n) : (to > RECENT_TRANSFER_BLOCKS ? to - RECENT_TRANSFER_BLOCKS : 0n);
  const slot0Slot = toHex(BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [chosen.poolId, POOLS_SLOT]))), { size: 32 });

  const [metaRes, swapsRes, transfersRes] = await Promise.all([
    readMulticall(rpc, addrs.multicall3, [
      { target: token, data: encodeFunctionData({ abi: erc20MetaAbi, functionName: 'name' }) },
      { target: token, data: encodeFunctionData({ abi: erc20MetaAbi, functionName: 'symbol' }) },
      { target: token, data: encodeFunctionData({ abi: erc20MetaAbi, functionName: 'decimals' }) },
      { target: token, data: encodeFunctionData({ abi: erc20MetaAbi, functionName: 'totalSupply' }) },
      { target: addrs.poolManager, data: encodeFunctionData({ abi: managerAbi, functionName: 'extsload', args: [slot0Slot] }) },
    ]).catch(() => null),
    prefetchedSwaps
      ? Promise.resolve(prefetchedSwaps)
      : logsSpan(rpc, { address: addrs.poolManager, topics: [SWAP_TOPIC, chosen.poolId] }, swapFrom, to, { maxSpan: MAX_ADDR_LOG_SPAN, maxLogs: MAX_SWAP_LOGS, maxCalls: 4, capOnResultLimit: true }).catch(() => ({ logs: [] as RawLog[], capped: true })),
    logsSpan(rpc, { address: token, topics: [TRANSFER_TOPIC] }, transferFrom, to, { maxSpan: MAX_ADDR_LOG_SPAN, maxLogs: isRecent ? MAX_TRANSFER_LOGS : MAX_PARTIAL_TRANSFER_LOGS, maxCalls: 4, capOnResultLimit: true }).catch(() => ({ logs: [] as RawLog[], capped: true })),
  ]);

  // If the full 24h swap query exceeded the 10k-log cap (ultra-high-volume pool), grab the latest ~2h window in 1 call.
  let swaps = swapsRes.logs;
  if (swapsRes.capped && swaps.length === 0) {
    const recentSwapsFrom = to > RECENT_TRANSFER_BLOCKS ? to - RECENT_TRANSFER_BLOCKS : swapFrom;
    const recentS = await logsSpan(rpc, { address: addrs.poolManager, topics: [SWAP_TOPIC, chosen.poolId] }, recentSwapsFrom, to, { maxSpan: RECENT_TRANSFER_BLOCKS, maxLogs: MAX_SWAP_LOGS, maxCalls: 3, capOnResultLimit: true }).catch(() => ({ logs: [] as RawLog[], capped: true }));
    swaps = recentS.logs;
  }

  let transfers = transfersRes.logs;
  let partialHistory = !isRecent || transfersRes.capped;
  if (transfersRes.capped && transfers.length === 0) {
    // Full transfer log history exceeded 10k cap: fetch recent ~2h window in 1 call and mark historyPartial cleanly.
    const fallbackFrom = to > RECENT_TRANSFER_BLOCKS ? to - RECENT_TRANSFER_BLOCKS : 0n;
    const recentT = await logsSpan(rpc, { address: token, topics: [TRANSFER_TOPIC] }, fallbackFrom, to, { maxSpan: RECENT_TRANSFER_BLOCKS, maxLogs: MAX_PARTIAL_TRANSFER_LOGS, maxCalls: 2, capOnResultLimit: true }).catch(() => ({ logs: [] as RawLog[], capped: true }));
    transfers = recentT.logs;
    partialHistory = true;
  }

  let supplyFromChain = false;
  if (metaRes) {
    const name = metaRes(0, d => decodeFunctionResult({ abi: erc20MetaAbi, functionName: 'name', data: d }));
    const symbol = metaRes(1, d => decodeFunctionResult({ abi: erc20MetaAbi, functionName: 'symbol', data: d }));
    const decimals = metaRes(2, d => Number(decodeFunctionResult({ abi: erc20MetaAbi, functionName: 'decimals', data: d })));
    const totalSupply = metaRes(3, d => decodeFunctionResult({ abi: erc20MetaAbi, functionName: 'totalSupply', data: d }));
    const slot0 = metaRes(4, d => BigInt(d));
    if (name !== null) coin.name = name;
    if (symbol !== null) coin.symbol = symbol;
    if (decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36) coin.decimals = decimals;
    if (totalSupply !== null && totalSupply > 0n && (coin.supply === 0n || partialHistory)) { coin.supply = totalSupply; supplyFromChain = true; }
    if (slot0 !== null) {
      const sqrt = slot0 & ((1n << 160n) - 1n);
      const liveTick = Number(BigInt.asIntN(24, (slot0 >> 160n) & 0xffffffn));
      if (sqrt > 0n) {
        if (coin.quote === zeroAddress && !coin.flipped) coin.sqrtPriceX96 = sqrt;
        const livePrice = coin.quote === zeroAddress
          ? openPriceAt(liveTick, true)
          : (() => {
            const q = quoteOf(coin.quote);
            return q ? openPriceAt(liveTick, !coin.flipped) * 10 ** (18 - q.decimals) * q.ethPer : undefined;
          })();
        if (livePrice && Number.isFinite(livePrice) && livePrice > 0) coin.openPrice = livePrice;
      }
    }
  }

  // Apply transfers in chain order.
  const order = (a: RawLog, b: RawLog) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex));
  for (const log of [...transfers].sort(order)) {
    if (log.topics.length !== 3 || log.data.length < 66) continue;
    const block = Number(BigInt(log.blockNumber));
    const flow = {
      tx: log.transactionHash,
      block,
      ts: stamp(log),
      from: `0x${log.topics[1]!.slice(26)}`.toLowerCase(),
      to: `0x${log.topics[2]!.slice(26)}`.toLowerCase(),
      value: BigInt(log.data.slice(0, 66)),
    };
    coin.flows.push(flow);
    if (!supplyFromChain && !partialHistory && coin.supplyFromMints && flow.from === zeroAddress) coin.supply += flow.value;
    if (coin.flows.length > maxFlows) compactFlows(coin as unknown as CoinState, maxFlows);
  }

  // Apply swaps in chain order.
  const quoted = coin.quote !== zeroAddress;
  const quoteEthPer = quoted ? quoteOf(coin.quote)?.ethPer ?? null : null;
  for (const log of [...swaps].sort(order)) {
    try {
      const { args } = decodeEventLog({ abi: swapAbi, topics: log.topics as [Hex, ...Hex[]], data: log.data });
      const block = Number(BigInt(log.blockNumber));
      const ts = stamp(log);
      const swap = { amount0: args.amount0, amount1: args.amount1, sqrtPriceX96: args.sqrtPriceX96, sender: args.sender, tx: log.transactionHash, block, ts };
      const trade = quoted
        ? (coin.quoteConverted && quoteEthPer !== null ? quotedSwapTrade(coin.flipped, swap, { decimals: coin.quoteConverted.decimals, ethPer: quoteEthPer }) : null)
        : tradeFromSwap({ ...swap, amount0: coin.flipped ? args.amount1 : args.amount0, amount1: coin.flipped ? args.amount0 : args.amount1 });
      if (!quoted && !coin.flipped && args.sqrtPriceX96 > 0n) coin.sqrtPriceX96 = args.sqrtPriceX96;
      if (trade) {
        coin.trades.push(trade);
        if (coin.trades.length > maxTrades) coin.trades.splice(0, coin.trades.length - maxTrades);
        coin.netHype += trade.side === 'buy' ? trade.hype : -trade.hype;
      }
    } catch { /* skip malformed swap log */ }
  }

  if (partialHistory) coin.firstScanSec = -1;
  coin.pinnedUntil = nowSec + DISCOVER_PIN_SEC;
  return coin as unknown as CoinState;
}

async function hydratePonsCurveCoin(
  launchLog: RawLog,
  to: bigint,
  stamp: (l: RawLog) => number,
  deps: DiscoverDeps,
): Promise<CoinState | null> {
  const { rpc, addrs, nowSec, maxTrades } = deps;
  const ev = decodeRobinhoodLog(launchLog, addrs);
  if (!ev || ev.kind !== 'launch') return null;
  const launchTs = stamp(launchLog);
  let coin = applyRobinhoodEvent(undefined, ev, { addrs, ts: launchTs });
  if (!coin || !coin.curve) return null;

  const curve = coin.curve.address;
  const launchBlock = BigInt(ev.block);
  const isRecent = to >= launchBlock && to - launchBlock <= KEEP_BLOCKS;
  const tradeFrom = isRecent ? launchBlock : (to > DAY_BLOCKS ? to - DAY_BLOCKS : 0n);

  const [metaRes, curveTradesRes] = await Promise.all([
    readMulticall(rpc, addrs.multicall3, [
      { target: coin.token, data: encodeFunctionData({ abi: erc20MetaAbi, functionName: 'name' }) },
      { target: coin.token, data: encodeFunctionData({ abi: erc20MetaAbi, functionName: 'symbol' }) },
      { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'realQuoteReserve' }) },
      { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'sellableTokens' }) },
      { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'graduated' }) },
    ]).catch(() => null),
    logsSpan(rpc, { address: curve, topics: [[CURVE_BUY_TOPIC, CURVE_SELL_TOPIC]] }, tradeFrom, to, { maxSpan: 850_000n, maxLogs: MAX_SWAP_LOGS }).catch(() => ({ logs: [] as RawLog[], capped: true })),
  ]);

  const order = (a: RawLog, b: RawLog) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex));
  for (const log of [...curveTradesRes.logs].sort(order)) {
    const cev = decodeRobinhoodLog(log, addrs, () => coin!.token);
    if (cev?.kind === 'curve_trade') {
      coin = applyRobinhoodEvent(coin, cev, { addrs, ts: stamp(log), maxTrades }) ?? coin;
    }
  }

  if (metaRes && coin.curve) {
    const name = metaRes(0, d => decodeFunctionResult({ abi: erc20MetaAbi, functionName: 'name', data: d }));
    const symbol = metaRes(1, d => decodeFunctionResult({ abi: erc20MetaAbi, functionName: 'symbol', data: d }));
    const rq = metaRes(2, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'realQuoteReserve', data: d }));
    const st = metaRes(3, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'sellableTokens', data: d }));
    const grad = metaRes(4, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'graduated', data: d }));
    if (name !== null) coin.name = name;
    if (symbol !== null) coin.symbol = symbol;
    if (rq !== null) coin.curve = { ...coin.curve, realQuoteReserve: rq };
    if (st !== null) coin.curve = { ...coin.curve, realTokenReserve: st };
    if (grad === true) coin.graduated = true;
  }

  if (!isRecent) coin.firstScanSec = -1;
  coin.pinnedUntil = nowSec + DISCOVER_PIN_SEC;
  return coin as unknown as CoinState;
}

export interface ActivePonsCurve {
  curve: Address;
  token: Address;
  realQuoteReserve: bigint;
  sellableTokens: bigint;
  launchedAt: number;
}

/**
 * Find ungraduated native-ETH Pons bonding curves receiving buys recently (including curves launched >25h ago that
 * woke up and are approaching graduation) so the "About to graduate" column stays live and complete.
 */
export async function findActivePonsCurves(
  rpc: Rpc,
  addrs: RobinhoodAddresses,
  to: bigint,
  known: { token(t: string): boolean; pool(id: string): boolean },
  minReserveWei = 15n * 10n ** 16n, // 0.15 ETH (~3.6% of 4.2 ETH curve)
): Promise<ActivePonsCurve[]> {
  const from = to > CURVE_SCAN_BLOCKS ? to - CURVE_SCAN_BLOCKS : 0n;
  const buys = await logsSpan(rpc, { topics: [CURVE_BUY_TOPIC] }, from, to, { maxSpan: CURVE_SCAN_BLOCKS, maxLogs: 5_000, maxCalls: 2, capOnResultLimit: true }).catch(() => ({ logs: [] as RawLog[], capped: false }));
  const counts = new Map<string, number>();
  for (const log of buys.logs) {
    const c = log.address.toLowerCase();
    if (known.pool(c)) continue;
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const curves = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([c]) => getAddress(c));
  if (!curves.length) return [];

  const calls = curves.flatMap(curve => [
    { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'token' }) },
    { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'factory' }) },
    { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'pairToken' }) },
    { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'realQuoteReserve' }) },
    { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'sellableTokens' }) },
    { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'graduated' }) },
    { target: curve, data: encodeFunctionData({ abi: ponsCurveReadAbi, functionName: 'launchedAt' }) },
  ]);
  const read = await readMulticall(rpc, addrs.multicall3, calls).catch(() => null);
  if (!read) return [];

  const out: ActivePonsCurve[] = [];
  for (let i = 0; i < curves.length; i++) {
    const base = i * 7;
    const token = read(base, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'token', data: d }));
    const factory = read(base + 1, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'factory', data: d }));
    const pairToken = read(base + 2, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'pairToken', data: d }));
    const rq = read(base + 3, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'realQuoteReserve', data: d }));
    const st = read(base + 4, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'sellableTokens', data: d }));
    const grad = read(base + 5, d => decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'graduated', data: d }));
    const launchedAt = read(base + 6, d => Number(decodeFunctionResult({ abi: ponsCurveReadAbi, functionName: 'launchedAt', data: d }))) ?? 0;
    if (!token || !factory || !same(factory, addrs.factory) || pairToken !== zeroAddress || grad !== false || rq === null || st === null) continue;
    if (known.token(token)) continue;
    if (rq < minReserveWei) continue;
    out.push({ curve: curves[i]!, token, realQuoteReserve: rq, sellableTokens: st, launchedAt });
  }
  return out.sort((a, b) => (b.realQuoteReserve > a.realQuoteReserve ? 1 : b.realQuoteReserve < a.realQuoteReserve ? -1 : 0)).slice(0, 6);
}

const HOT_POOL_BLOCKS = 9_000n; // ~15 minutes on Robinhood Chain
const HOT_POOL_MIN_SWAPS = 10;
const HOT_POOLS_PER_ROUND = 8;

/**
 * Background discovery for both (a) the busiest untracked Uniswap v4 pools trading in the last 15 minutes
 * (regardless of launchpad or age) and (b) ungraduated Pons bonding curves actively filling toward graduation
 * (including older curves that woke up after 25h).
 */
export async function discoverActiveRobinhood(
  to: bigint,
  known: { token(t: string): boolean; pool(id: string): boolean },
  skipPools: Set<string>,
  deps: DiscoverDeps,
): Promise<CoinState[]> {
  const { rpc, archiveRpc, addrs, headTs, blockTimeSec, quoteOf } = deps;
  const adopted: CoinState[] = [];
  const seenTokens = new Set<string>();
  const stamp = (l: RawLog) => l.blockTimestamp && BigInt(l.blockTimestamp) > 0n
    ? Number(BigInt(l.blockTimestamp))
    : Math.round(headTs - Number(to - BigInt(l.blockNumber)) * blockTimeSec);
  const markSkip = (id: string) => {
    skipPools.add(id);
    if (skipPools.size > 4_096) {
      const oldest = skipPools.values().next().value;
      if (oldest !== undefined) skipPools.delete(oldest);
    }
  };

  // Part A: hottest untracked Uniswap v4 pools in the last 15 minutes.
  try {
    const recentFrom = to > HOT_POOL_BLOCKS ? to - HOT_POOL_BLOCKS : 0n;
    const swaps = await logsSpan(rpc, { address: addrs.poolManager, topics: [SWAP_TOPIC] }, recentFrom, to, { maxSpan: HOT_POOL_BLOCKS, maxLogs: 10_000 });
    const counts = new Map<string, number>();
    for (const s of swaps.logs) {
      const id = s.topics[1]?.toLowerCase();
      if (!id || known.pool(id) || skipPools.has(id)) continue;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const hotIds = [...counts.entries()]
      .filter(([, n]) => n >= HOT_POOL_MIN_SWAPS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, HOT_POOLS_PER_ROUND)
      .map(([id]) => id as Hex);

    for (const poolId of hotIds) {
      try {
        const initLog = await findInitLogByPoolId(rpc, addrs.poolManager, poolId, to, blockTimeSec, deps.fetch);
        if (!initLog) continue;
        const ev = decodeRobinhoodLog(initLog, addrs, undefined, { quotedPools: true });
        if (!ev || (ev.kind !== 'pool_init' && ev.kind !== 'graduated')) { markSkip(poolId); continue; }
        const { key } = ev;
        const isCore = (a: Address) => a === zeroAddress || same(a, addrs.weth) || same(a, addrs.usdg) || !!quoteOf(a);
        // Ensure potential non-ETH quote tokens are checked once before deciding whether to skip.
        if (key.currency0 !== zeroAddress && deps.ensureQuotes) {
          const toCheck = [key.currency0, key.currency1].filter(a => a !== zeroAddress && !quoteOf(a));
          if (toCheck.length) await deps.ensureQuotes(toCheck, rpc).catch(() => undefined);
        }
        let token: Address | null = null;
        if (key.currency0 === zeroAddress) {
          if (isCore(key.currency1)) { markSkip(poolId); continue; }
          token = key.currency1;
        } else {
          const qa = quoteOf(key.currency0), qb = quoteOf(key.currency1);
          if (qa && !qb && !same(key.currency1, addrs.weth) && !same(key.currency1, addrs.usdg)) token = key.currency1;
          else if (qb && !qa && !same(key.currency0, addrs.weth) && !same(key.currency0, addrs.usdg)) token = key.currency0;
          else { markSkip(poolId); continue; }
        }
        const tk = token.toLowerCase();
        if (known.token(tk) || seenTokens.has(tk)) { markSkip(poolId); continue; }
        const decoded: DecodedPoolInit = { log: initLog, kind: ev.kind, key, poolId, sqrtPriceX96: ev.sqrtPriceX96, tick: ev.tick, block: ev.block };
        let ponsLaunch: RawLog | null = null;
        if (ev.kind === 'graduated') {
          const from12d = to > MAX_ADDR_LOG_SPAN ? to - MAX_ADDR_LOG_SPAN : 0n;
          const res = await logsSpan(rpc, { address: addrs.factory, topics: [TOKEN_LAUNCHED_TOPIC, topicAddr(token)] }, from12d, to, { maxLogs: 3 }).catch(() => ({ logs: [] as RawLog[], capped: false }));
          ponsLaunch = res.logs[0] ?? null;
        }
        const coin = await hydratePoolCoin(decoded, ponsLaunch, token, to, stamp, deps);
        if (coin) { seenTokens.add(tk); adopted.push(coin); }
      } catch { /* try again next round */ }
    }
  } catch { /* non-fatal; retried on next background discovery round */ }

  // Part B: active ungraduated Pons bonding curves approaching graduation.
  try {
    const activeCurves = await findActivePonsCurves(rpc, addrs, to, known);
    for (const c of activeCurves) {
      const tk = c.token.toLowerCase();
      if (known.token(tk) || seenTokens.has(tk)) continue;
      try {
        const from12d = to > MAX_ADDR_LOG_SPAN ? to - MAX_ADDR_LOG_SPAN : 0n;
        let launchLogs = (await logsSpan(rpc, { address: addrs.factory, topics: [TOKEN_LAUNCHED_TOPIC, topicAddr(c.token)] }, from12d, to, { maxLogs: 3, maxCalls: 2 })).logs;
        if (!launchLogs.length && c.launchedAt > 0 && c.launchedAt < headTs) {
          const ageSec = Math.max(0, headTs - c.launchedAt);
          const est = to > BigInt(Math.round(ageSec / blockTimeSec)) ? to - BigInt(Math.round(ageSec / blockTimeSec)) : 0n;
          const lo = est > 4_500_000n ? est - 4_500_000n : 0n;
          const hi = est + 4_500_000n < to ? est + 4_500_000n : to;
          launchLogs = (await logsSpan(rpc, { address: addrs.factory, topics: [TOKEN_LAUNCHED_TOPIC, topicAddr(c.token)] }, lo, hi, { maxLogs: 3, maxCalls: 2 })).logs;
        }
        if (!launchLogs.length) {
          const deployed = await deps.deployBlockFn(archiveRpc, c.token, to).catch(() => null);
          if (deployed !== null) {
            const hi = deployed + 2_000n < to ? deployed + 2_000n : to;
            launchLogs = (await logsSpan(rpc, { address: addrs.factory, topics: [TOKEN_LAUNCHED_TOPIC, topicAddr(c.token)] }, deployed, hi, { maxLogs: 3, maxCalls: 2 })).logs;
          }
        }
        if (!launchLogs[0]) continue;
        const coin = await hydratePonsCurveCoin(launchLogs[0], to, stamp, deps);
        if (coin) { seenTokens.add(tk); adopted.push(coin); }
      } catch { /* try again next round */ }
    }
  } catch { /* non-fatal; retried on next round */ }

  return adopted;
}

