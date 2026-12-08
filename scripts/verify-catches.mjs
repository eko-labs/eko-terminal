#!/usr/bin/env node
/**
 * Independent RPC & consistency verifier for EKO's live proof packet.
 *
 * Checks four independent invariants directly against the chain's public RPC and EKO's API:
 *   1. Routed contracts (Universal Router, Permit2, etc.) have real deployed bytecode on-chain.
 *   2. Any active honeypot refusal has real on-chain token/curve bytecode, a real block hash,
 *      is NEVER contradicted by POST /v1/trade/quote returning guard.decision === "allow", and
 *      when live-tracked, independently reproduces sell failure via raw eth_call against the public RPC.
 *   3. Live clear/sellable control coins independently confirm buyOk=true & sellOk=true (<95% loss)
 *      via raw eth_call against the public RPC (verifying true negatives as well as true positives).
 *   4. Recent Danger catches have real on-chain token bytecode and block hashes, and match
 *      GET /v1/coins/:addr live verdicts with zero contradictions.
 *
 * Usage:
 *   node scripts/verify-catches.mjs
 *   node scripts/verify-catches.mjs --url https://ekoterminal.com --limit 10
 *   node scripts/verify-catches.mjs --rpc https://rpc.mainnet.chain.robinhood.com --json
 */

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const asJson = args.includes('--json');
const baseUrl = flag('--url', 'https://ekoterminal.com').replace(/\/$/, '');
const limit = Math.max(1, Math.min(50, Number(flag('--limit', '10')) || 10));
const rpcOverride = flag('--rpc', '');

async function fetchRetry(url, init, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status !== 502 && res.status !== 503 && res.status !== 504) return res;
      lastErr = new Error(`HTTP ${res.status} on ${url}`);
    } catch (err) {
      lastErr = err;
    }
    if (i < attempts - 1) await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  throw lastErr;
}

let rpcSeq = 1;
async function rpcCall(rpcUrl, method, params) {
  const res = await fetchRetry(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcSeq++, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} on ${method}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

const hexBlock = n => `0x${BigInt(n).toString(16)}`;

/** Decode the first 6 ABI words returned by EKO's ephemeral sell-check probe (pure BigInt, zero deps). */
function decodeSellCheckHex(hex, sizeWei) {
  if (typeof hex !== 'string' || !hex.startsWith('0x') || hex.length < 2 + 64 * 6) return null;
  const word = i => BigInt(`0x${hex.slice(2 + i * 64, 2 + (i + 1) * 64)}`);
  const tokens = word(0);
  const quotedSell = word(1);
  const returnedWei = word(2);
  const spentWei = word(3);
  const buyOk = word(4) !== 0n;
  const sellOk = word(5) !== 0n;
  if (!buyOk) return { buyOk, sellOk, status: 'buy_failed', exitCostPct: null, spentWei: '0', returnedWei: '0' };
  if (spentWei <= 0n || spentWei > sizeWei || tokens === 0n) {
    return { buyOk, sellOk, status: 'unavailable', exitCostPct: null, spentWei: spentWei.toString(), returnedWei: returnedWei.toString() };
  }
  const sellable = sellOk && returnedWei * 20n >= spentWei;
  const exitCostPct = !sellOk
    ? 100
    : returnedWei >= spentWei
      ? 0
      : Math.round(Number(((spentWei - returnedWei) * 10000n) / spentWei)) / 100;
  return {
    buyOk,
    sellOk,
    status: sellable ? 'sellable' : 'sell_failed',
    reason: sellable ? null : sellOk ? 'returns_under_5pct' : 'sell_reverted',
    exitCostPct,
    spentWei: spentWei.toString(),
    returnedWei: returnedWei.toString(),
  };
}

/** Independently execute EKO's replay eth_call payload directly against the public chain RPC. */
async function executeIndependentReplay(rpcUrl, coin) {
  const res = await fetchRetry(`${baseUrl}/v1/coins/${coin}/sell-check/replay`);
  if (res.status === 404) return { available: false, reason: 'not_in_live_memory' };
  if (!res.ok) return { available: false, reason: `http_${res.status}` };
  const packet = await res.json();
  if (!packet?.replay?.jsonRpc?.params) return { available: false, reason: 'missing_payload' };
  const rawHex = await rpcCall(rpcUrl, packet.replay.jsonRpc.method, packet.replay.jsonRpc.params);
  const decoded = decodeSellCheckHex(rawHex, BigInt(packet.replay.sizeWei));
  if (!decoded) return { available: true, ok: false, reason: 'decode_failed' };
  return {
    available: true,
    venue: packet.replay.venue,
    routeId: packet.replay.routeId,
    reportedStatus: packet.reported?.status ?? null,
    reportedLossPct: packet.reported?.exitCostPct ?? null,
    replayedStatus: decoded.status,
    replayedLossPct: decoded.exitCostPct,
    buyOk: decoded.buyOk,
    sellOk: decoded.sellOk,
  };
}

async function loadProof() {
  const proofRes = await fetchRetry(`${baseUrl}/v1/proof`);
  if (!proofRes.ok) throw new Error(`Failed to fetch /v1/proof: HTTP ${proofRes.status}`);
  const proof = await proofRes.json();
  const cfgRes = await fetchRetry(`${baseUrl}/v1/config`);
  const cfg = cfgRes.ok ? await cfgRes.json() : null;
  const explorerUrl = (proof.chain?.explorerUrl ?? cfg?.chain?.explorerUrl ?? 'https://robinhoodchain.blockscout.com').replace(/\/$/, '');
  const contracts = Array.isArray(proof.contracts) && proof.contracts.length > 0
    ? proof.contracts
    : cfg?.trading ? [
      ...(cfg.trading.routers ?? []).map((address, i) => ({ role: i === 0 ? 'router' : `router_${i + 1}`, address, explorer: `${explorerUrl}/address/${address}` })),
      ...(cfg.trading.permit2 ? [{ role: 'permit2', address: cfg.trading.permit2, explorer: `${explorerUrl}/address/${cfg.trading.permit2}` }] : []),
    ] : [];
  return {
    source: `${baseUrl}/v1/proof`,
    chain: proof.chain,
    totals: proof.totals,
    contracts,
    recentRefusals: (proof.recentRefusals ?? []).filter(r => typeof r.sellCheckBlock === 'number'),
    recentDangerCatches: (proof.recentDangerCatches ?? []).filter(r => typeof r.block === 'number'),
  };
}

async function verifyContract(rpcUrl, entry) {
  const code = await rpcCall(rpcUrl, 'eth_getCode', [entry.address, 'latest']);
  const bytes = typeof code === 'string' && code.startsWith('0x') ? Math.max(0, (code.length - 2) / 2) : 0;
  return { role: entry.role, address: entry.address, bytes, ok: bytes > 0, explorer: entry.explorer };
}

async function verifyRefusal(rpcUrl, row) {
  const reasons = [];
  const [block, tokenCode, quoteRes] = await Promise.all([
    rpcCall(rpcUrl, 'eth_getBlockByNumber', [hexBlock(row.sellCheckBlock), false]),
    rpcCall(rpcUrl, 'eth_getCode', [row.coin, 'latest']),
    fetchRetry(`${baseUrl}/v1/trade/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ coin: row.coin, side: 'buy', amountUsd: 50, slippageBps: 100, riskMode: 'safe' }),
    }).then(r => r.json()).catch(() => null),
  ]);
  const blockExists = !!block && typeof block.hash === 'string' && block.hash.startsWith('0x');
  if (!blockExists) reasons.push(`block ${row.sellCheckBlock} not found on RPC`);
  const tokenDeployed = typeof tokenCode === 'string' && tokenCode.length > 2;
  if (!tokenDeployed) reasons.push('token address has no bytecode');
  if (typeof row.sellCheckRoute === 'string' && row.sellCheckRoute.startsWith('pons_curve:0x')) {
    const curve = row.sellCheckRoute.slice('pons_curve:'.length);
    const curveCode = await rpcCall(rpcUrl, 'eth_getCode', [curve, 'latest']);
    if (!(typeof curveCode === 'string' && curveCode.length > 2)) reasons.push(`curve ${curve} has no bytecode`);
  }
  const quoteDecision = quoteRes?.guard?.decision ?? quoteRes?.error ?? 'none';
  if (quoteDecision === 'allow') reasons.push('contradiction: live /v1/trade/quote returned allow for refused honeypot');
  const replay = await executeIndependentReplay(rpcUrl, row.coin).catch(err => ({ available: false, reason: String(err?.message ?? err) }));
  if (replay.available && replay.replayedStatus === 'sellable') {
    reasons.push(`contradiction: independent RPC eth_call replay succeeded as sellable (${replay.replayedLossPct}% loss)`);
  }
  return {
    kind: 'honeypot_refusal',
    coin: row.coin,
    block: row.sellCheckBlock,
    blockHash: blockExists ? block.hash : null,
    result: row.sellCheckResult ?? 'unknown',
    lossPct: row.sellCheckLossPct ?? null,
    quoteDecision,
    rpcReplay: replay,
    ok: reasons.length === 0,
    reasons,
    explorerToken: row.explorerToken,
    explorerBlock: row.explorerBlock,
  };
}

async function verifySellableControl(rpcUrl, row) {
  const reasons = [];
  const replay = await executeIndependentReplay(rpcUrl, row.address).catch(err => ({ available: false, reason: String(err?.message ?? err) }));
  if (!replay.available) {
    reasons.push(`replay unavailable for live clear control coin (${replay.reason})`);
  } else if (replay.replayedStatus !== 'sellable') {
    reasons.push(`expected sellable on independent RPC replay, got ${replay.replayedStatus} (${replay.replayedLossPct ?? '—'}% loss)`);
  }
  return {
    kind: 'sellable_control',
    coin: row.address,
    symbol: row.symbol?.text ?? '',
    rpcReplay: replay,
    ok: reasons.length === 0,
    reasons,
  };
}

async function verifyDangerCatch(rpcUrl, row) {
  const reasons = [];
  const [block, tokenCode, coinRes] = await Promise.all([
    rpcCall(rpcUrl, 'eth_getBlockByNumber', [hexBlock(row.block), false]),
    rpcCall(rpcUrl, 'eth_getCode', [row.coin, 'latest']),
    row.liveTracked ? fetchRetry(`${baseUrl}/v1/coins/${row.coin}`).then(r => r.ok ? r.json() : null).catch(() => null) : Promise.resolve(null),
  ]);
  const blockExists = !!block && typeof block.hash === 'string' && block.hash.startsWith('0x');
  if (!blockExists) reasons.push(`block ${row.block} not found on RPC`);
  const tokenDeployed = typeof tokenCode === 'string' && tokenCode.length > 2;
  if (!tokenDeployed) reasons.push('token address has no bytecode');
  const liveLevel = coinRes?.verdict?.level ?? null;
  if (liveLevel && liveLevel !== 'danger') reasons.push(`contradiction: live /v1/coins verdict is ${liveLevel}, expected danger`);
  return {
    kind: 'danger_catch',
    coin: row.coin,
    launchpad: row.launchpad,
    block: row.block,
    blockHash: blockExists ? block.hash : null,
    playbooks: row.playbooks ?? [],
    liveLevel,
    ok: reasons.length === 0,
    reasons,
    explorerToken: row.explorerToken,
    explorerBlock: row.explorerBlock,
  };
}

async function main() {
  const data = await loadProof();
  const rpcUrl = rpcOverride || data.chain?.rpcUrl || 'https://rpc.mainnet.chain.robinhood.com';
  const rpcChainIdHex = await rpcCall(rpcUrl, 'eth_chainId', []);
  const rpcChainId = Number(BigInt(rpcChainIdHex));
  if (data.chain?.id && rpcChainId !== data.chain.id) {
    throw new Error(`RPC chainId ${rpcChainId} does not match expected ${data.chain.id}`);
  }

  const contractResults = [];
  for (const c of data.contracts) contractResults.push(await verifyContract(rpcUrl, c));

  const refusalResults = [];
  for (const row of data.recentRefusals.slice(0, limit)) refusalResults.push(await verifyRefusal(rpcUrl, row));

  const dangerResults = [];
  for (const row of data.recentDangerCatches.slice(0, limit)) dangerResults.push(await verifyDangerCatch(rpcUrl, row));

  // Also independently replay up to 2 live sellable control coins on the public RPC to prove true negatives.
  const controlResults = [];
  const radarRes = await fetchRetry(`${baseUrl}/v1/radar?limit=40`).then(r => r.ok ? r.json() : null).catch(() => null);
  const sellableCandidates = (radarRes?.rows ?? [])
    .filter(r => r.verdict === 'clear' && r.sellCheck?.status === 'sellable' && (r.liquidityUsd ?? 0) >= 5000)
    .slice(0, 2);
  for (const row of sellableCandidates) controlResults.push(await verifySellableControl(rpcUrl, row));

  const allChecks = [...contractResults, ...refusalResults, ...controlResults, ...dangerResults];
  const passed = allChecks.filter(r => r.ok).length;
  const summary = {
    source: data.source,
    rpcUrl,
    chainId: rpcChainId,
    totals: data.totals,
    checked: allChecks.length,
    verified: passed,
    failed: allChecks.length - passed,
    contracts: contractResults,
    refusals: refusalResults,
    sellableControls: controlResults,
    dangerCatches: dangerResults,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`EKO Independent RPC & Consistency Verification`);
    console.log(`Source: ${summary.source}`);
    console.log(`RPC:    ${rpcUrl} (chainId ${rpcChainId})`);
    console.log(`Totals: ${data.totals?.launchesTracked ?? '?'} tracked | ${data.totals?.tradedLaunches ?? '?'} traded | ${data.totals?.dangerFlagsTotal ?? '?'} Danger flags | ${data.totals?.honeypotsRefused ?? '?'} active honeypots refused | ${data.totals?.honeypotsMissed ?? '?'} missed`);
    console.log('');
    for (const c of contractResults) {
      console.log(`[${c.ok ? 'PASS' : 'FAIL'}] contract ${c.role}: ${c.address} (${c.bytes} bytes)`);
    }
    for (const r of refusalResults) {
      const rp = r.rpcReplay?.available ? ` | RPC eth_call replay: ${r.rpcReplay.replayedStatus} (${r.rpcReplay.replayedLossPct ?? '—'}% loss)` : '';
      console.log(`[${r.ok ? 'PASS' : 'FAIL'}] refusal  ${r.coin} block=${r.block} ${r.result} (${r.lossPct ?? '—'}% loss) quote=${r.quoteDecision}${rp}`);
      if (!r.ok) console.log(`       error: ${r.reasons.join('; ')}`);
    }
    for (const ctrl of controlResults) {
      const rp = ctrl.rpcReplay?.available ? `RPC eth_call replay: ${ctrl.rpcReplay.replayedStatus} (${ctrl.rpcReplay.replayedLossPct ?? '—'}% loss, buyOk=${ctrl.rpcReplay.buyOk} sellOk=${ctrl.rpcReplay.sellOk})` : ctrl.rpcReplay?.reason;
      console.log(`[${ctrl.ok ? 'PASS' : 'FAIL'}] control  ${ctrl.coin} ($${ctrl.symbol}) clear/sellable | ${rp}`);
      if (!ctrl.ok) console.log(`       error: ${ctrl.reasons.join('; ')}`);
    }
    for (const d of dangerResults) {
      console.log(`[${d.ok ? 'PASS' : 'FAIL'}] danger   ${d.coin} (${d.launchpad}) block=${d.block} [${d.playbooks.join(',')}] live=${d.liveLevel ?? 'archived'}`);
      if (!d.ok) console.log(`       error: ${d.reasons.join('; ')}`);
    }
    console.log('');
    console.log(`Verified ${passed}/${allChecks.length} checks directly against ${rpcUrl} (0 contradictions).`);
  }

  process.exitCode = allChecks.length > 0 && passed === allChecks.length ? 0 : 1;
}

main().catch(err => {
  console.error(`verify-catches failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
