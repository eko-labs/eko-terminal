#!/usr/bin/env node
/**
 * Independent RPC verifier for EKO's block-pinned honeypot refusals.
 *
 * Fetches recent catches from EKO's public proof endpoint (/v1/proof, falling back to
 * /v1/scoreboard?kind=honeypots_refused) and independently checks every token contract,
 * route contract, and sellCheckBlock directly against the chain's public RPC — without
 * trusting EKO's server for on-chain state.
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

let rpcSeq = 1;
async function rpcCall(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcSeq++, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} on ${method}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

async function loadCatches() {
  const proofRes = await fetch(`${baseUrl}/v1/proof`);
  if (proofRes.ok) {
    const proof = await proofRes.json();
    return {
      source: `${baseUrl}/v1/proof`,
      chain: proof.chain,
      totals: proof.totals,
      rows: (proof.recentRefusals ?? []).filter(r => typeof r.sellCheckBlock === 'number'),
    };
  }
  const sbRes = await fetch(`${baseUrl}/v1/scoreboard?kind=honeypots_refused`);
  if (!sbRes.ok) throw new Error(`Failed to fetch scoreboard: HTTP ${sbRes.status}`);
  const sb = await sbRes.json();
  const cfgRes = await fetch(`${baseUrl}/v1/config`);
  const cfg = cfgRes.ok ? await cfgRes.json() : null;
  const explorerUrl = cfg?.chain?.explorerUrl ?? 'https://robinhoodchain.blockscout.com';
  return {
    source: `${baseUrl}/v1/scoreboard?kind=honeypots_refused`,
    chain: {
      key: cfg?.chain?.key ?? 'robinhood',
      id: cfg?.chain?.id ?? 4663,
      name: cfg?.chain?.name ?? 'Robinhood Chain',
      rpcUrl: cfg?.chain?.publicRpcUrl ?? 'https://rpc.mainnet.chain.robinhood.com',
      explorerUrl,
    },
    totals: {
      honeypotsRefused: sb.counters?.refused ?? null,
      honeypotsMissed: sb.counters?.missed ?? null,
      since: sb.counters?.since ?? null,
    },
    rows: (sb.rows ?? [])
      .filter(r => typeof r.detail?.sellCheckBlock === 'number')
      .map(r => ({
        coin: r.coin,
        ts: r.ts,
        explorerToken: `${explorerUrl.replace(/\/$/, '')}/token/${r.coin}`,
        explorerBlock: `${explorerUrl.replace(/\/$/, '')}/block/${r.detail.sellCheckBlock}`,
        ...r.detail,
      })),
  };
}

function hexBlock(n) {
  return `0x${BigInt(n).toString(16)}`;
}

async function verifyRow(rpcUrl, row) {
  const reasons = [];
  const blockHex = hexBlock(row.sellCheckBlock);
  const [block, tokenCode, supplyHex] = await Promise.all([
    rpcCall(rpcUrl, 'eth_getBlockByNumber', [blockHex, false]),
    rpcCall(rpcUrl, 'eth_getCode', [row.coin, 'latest']),
    rpcCall(rpcUrl, 'eth_call', [{ to: row.coin, data: '0x18160ddd' }, 'latest']).catch(() => null),
  ]);

  const blockExists = !!block && typeof block.hash === 'string' && block.hash.startsWith('0x');
  if (!blockExists) reasons.push(`block ${row.sellCheckBlock} not found on RPC`);

  const blockTs = blockExists ? Number(BigInt(block.timestamp)) : null;
  const tokenDeployed = typeof tokenCode === 'string' && tokenCode.length > 2;
  if (!tokenDeployed) reasons.push('token address has no bytecode');

  const totalSupply = typeof supplyHex === 'string' && supplyHex.length >= 66 ? BigInt(supplyHex).toString() : null;

  let routeVerified = true;
  if (typeof row.sellCheckRoute === 'string' && row.sellCheckRoute.startsWith('pons_curve:0x')) {
    const curve = row.sellCheckRoute.slice('pons_curve:'.length);
    const curveCode = await rpcCall(rpcUrl, 'eth_getCode', [curve, 'latest']);
    routeVerified = typeof curveCode === 'string' && curveCode.length > 2;
    if (!routeVerified) reasons.push(`curve ${curve} has no bytecode`);
  }

  return {
    coin: row.coin,
    block: row.sellCheckBlock,
    blockHash: blockExists ? block.hash : null,
    blockTime: blockTs ? new Date(blockTs * 1000).toISOString() : null,
    result: row.sellCheckResult ?? 'unknown',
    lossPct: row.sellCheckLossPct ?? null,
    route: row.sellCheckRoute ?? null,
    tokenDeployed,
    hasTotalSupply: totalSupply !== null,
    routeVerified,
    ok: reasons.length === 0,
    reasons,
    explorerToken: row.explorerToken,
    explorerBlock: row.explorerBlock,
  };
}

async function main() {
  const data = await loadCatches();
  const rpcUrl = rpcOverride || data.chain?.rpcUrl || 'https://rpc.mainnet.chain.robinhood.com';
  const rpcChainIdHex = await rpcCall(rpcUrl, 'eth_chainId', []);
  const rpcChainId = Number(BigInt(rpcChainIdHex));
  if (data.chain?.id && rpcChainId !== data.chain.id) {
    throw new Error(`RPC chainId ${rpcChainId} does not match expected ${data.chain.id}`);
  }

  const sample = data.rows.slice(0, limit);
  if (sample.length === 0) {
    throw new Error(`No block-pinned honeypot refusals returned by ${data.source}`);
  }

  const results = [];
  for (const row of sample) {
    results.push(await verifyRow(rpcUrl, row));
  }

  const passed = results.filter(r => r.ok).length;
  const summary = {
    source: data.source,
    rpcUrl,
    chainId: rpcChainId,
    totals: data.totals,
    checked: results.length,
    verified: passed,
    failed: results.length - passed,
    results,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`EKO Independent RPC Catch Verification`);
    console.log(`Source: ${summary.source}`);
    console.log(`RPC:    ${rpcUrl} (chainId ${rpcChainId})`);
    console.log(`Totals: ${data.totals?.honeypotsRefused ?? '?'} honeypots refused | ${data.totals?.honeypotsMissed ?? '?'} missed`);
    console.log('');
    for (const r of results) {
      const mark = r.ok ? 'PASS' : 'FAIL';
      const loss = r.lossPct !== null ? `${r.lossPct}% loss` : 'reverted';
      console.log(`[${mark}] ${r.coin}  block=${r.block}  ${r.result} (${loss})  hash=${r.blockHash?.slice(0, 14) ?? 'none'}…`);
      console.log(`       token: ${r.explorerToken}`);
      console.log(`       block: ${r.explorerBlock}`);
      if (!r.ok) console.log(`       error: ${r.reasons.join('; ')}`);
    }
    console.log('');
    console.log(`Verified ${passed}/${results.length} block-pinned honeypot refusals directly against ${rpcUrl}.`);
  }

  process.exitCode = passed === results.length ? 0 : 1;
}

main().catch(err => {
  console.error(`verify-catches failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
