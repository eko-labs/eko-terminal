<p align="center">
  <a href="https://ekoterminal.com"><img src=".github/banner.webp" alt="EKO: a trench terminal for Robinhood Chain" width="100%"></a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licence: PolyForm Noncommercial 1.0.0" src="https://img.shields.io/badge/licence-PolyForm%20Noncommercial%201.0.0-4EB7FA?style=flat-square"></a>
  <a href="#licence"><img alt="Non-commercial use only" src="https://img.shields.io/badge/use-non--commercial%20only-F0445A?style=flat-square"></a>
  <a href="https://ekoterminal.com"><img alt="Live at ekoterminal.com" src="https://img.shields.io/badge/live-ekoterminal.com-19D99F?style=flat-square"></a>
  <a href="https://x.com/EkoTerminal"><img alt="X: @EkoTerminal" src="https://img.shields.io/badge/X-@EkoTerminal-111827?style=flat-square"></a>
  <a href="https://github.com/eko-labs/eko-terminal/actions/workflows/verify-catches.yml"><img alt="Live RPC Catch Verification" src="https://github.com/eko-labs/eko-terminal/actions/workflows/verify-catches.yml/badge.svg"></a>
  <img alt="Chain: Robinhood Chain" src="https://img.shields.io/badge/chain-Robinhood%20Chain%20(4663)-0C1A2B?style=flat-square">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-2F95FF?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Node 22.12 or newer" src="https://img.shields.io/badge/node-%E2%89%A522.12-6F8499?style=flat-square&logo=node.js&logoColor=white">
</p>

**Stop buying coins you can't sell.** EKO tests whether a new token actually lets you exit, flags hidden taxes and
insider concentration before you trade, blocks buys on honeypots, and stamps every warning to a real block so anyone
can verify the math.

Live at [ekoterminal.com](https://ekoterminal.com) on Robinhood Chain (4663), native ETH. It scans Pons, Pangea and
long.xyz launches on their bonding curves and Uniswap v4 pools (trading routes native-ETH Pons curves, Pons/Pangea v4
pools, and WETH-quoted long.xyz v4 pools). The same code can also run for Elysium (99901, native HYPE, Montra and the
other Elysium launchpads); that deployment is paused.

> Not financial advice. A verdict describes buyer risk at one block; it is not a recommendation to buy.

## What it does

| | |
|---|---|
| **Radar** | Live coins ranked by the last hour's trading with real-time WebSocket delta updates (`radar` channel), 1-click **Tradeable** preset (hides Danger coins, `< $1K` liquidity, and zero-activity rows), market-cap buckets (`< $25K`, `$25K–$250K`, `$250K+`), holder-quality filters (`25+`/`100+` real holders, **Clean holders** `< 35%` never-bought), EKO score (capped at 75 on ≥60% 1h drops and 72 below `$50` liquidity), repeat early-buyer badges (`★ N`) + **Smart buyers** filter, short contract addresses, dump-test impact, and `$1,000` simulated exit cost. |
| **New pairs** | Launches streaming across three columns (New, About to graduate, Graduated) over WebSocket (`pairs` channel) with curve/graduation progress and **Smart buyers** filtering. |
| **Coin pages** | Live WebSocket coin ticks (`coin:<addr>`) and throttled flow updates (`flow:<addr>`), above-the-fold **Real holders** and **Top 5 P&L** glance tiles (linking directly to **Who's in**), 5m tape pulse, chart and trades, interactive **Verify the math** sell check, 1-click dithered **Proof Card PNG** export (`1200×630`), and a **Who's in** suite with **Top traders** (`Cashed out` realized vs. `On paper` unrealized P&L, `/v2/coins/:address/top-traders`), **Holder quality** (real `≥ $10` vs. dust vs. never-bought/transferred-in holders + 24-point growth sparkline, `/v2/coins/:address/holder-quality`), **Pre-call check** (wallets that bought before a timestamp and sold after, `/v2/coins/:address/precall`), repeat early buyers (`/v2/coins/:address/smart-buyers`), wallet tags, 1-click `+ Track`, deployer history (`/dev/<address>`), and linked devs. |
| **Scan** | Paste or deep-link (`/scan?address=0x…`) any token address for an immediate block-stamped check, interactive sell-check proof, and **Pre-call check**. |
| **Trading** | Non-custodial wallet trading with public walletless guarded quotes (`POST /v1/trade/quote`), optional client-side encrypted **Fast Wallet** session burner (Web Crypto `PBKDF2-SHA256` + `AES-GCM-256`, 30-minute idle auto-lock, zero server custody, zero plaintext key storage, 1-click withdraw to main wallet), customizable ETH/USD presets, Quick Buy, 25%/50%/100% sells, live on-chain unrealized P&L (`/v1/coins/:address/position`), and a 1-click switch to Sell 100% when Danger is flagged on a held coin. Zero terminal fee. |
| **Agent MCP (`/mcp`)** | Stateless streamable-HTTP MCP server with **12 tools** (`coin_verdict`, `guarded_quote`, `coin_card`, `playbook_match`, `deployer_history`, `new_launches`, `coins`, `watch`, `preflight`, `trade_prepare`, `journal`, `dump_test`), Blockscout explorer & open-rules links, copyable configs in the in-app **Agent MCP** modal, and setup packs at `/v1/packs`. |
| **Scoreboard & Proof** | Block-pinned honeypot refusals (`/v1/proof` and `/v1/scoreboard?kind=honeypots_refused`) with Blockscout token/block links, replayable sell-check parameters (`sellCheckBlock`, route, size, loss %), missed honeypots, daily cohorts, and standalone independent RPC verification (`node scripts/verify-catches.mjs`). |

## How it works

The live site is one service, [`apps/edge`](apps/edge): it follows its chain's head, keeps recent launches and probes
incrementally persisted in SQLite WAL (`apps/edge/src/snapshot-db.ts`) with block-cursor fast resume across restarts,
streams live `radar`, `pairs`, and `feed` deltas over WebSocket (`apps/edge/src/ws.ts`), runs deterministic checks and
sell simulations, and serves both the terminal ([`apps/web`](apps/web)) and landing/docs ([`apps/landing`](apps/landing)).
The same image builds for either chain: `EKO_CHAIN` (`robinhood` or `elysium`) picks it at start-up.

**No custom EKO contracts are deployed or required for the live terminal.** EKO reads chain state and routes wallet
trades directly against Robinhood Chain's existing Pons, Pangea, long.xyz, and Uniswap v4 contracts. Every graded
verdict is block-stamped (`asOfBlock`, `receipt.status: "block_stamped"`) with a deterministic `keccak256` hash over
the canonical verdict and sell-check simulation payload (`apps/edge/src/assess.ts`), rather than relying on an on-chain
notary registry.

### Robinhood Chain (4663) routed contracts

Full address manifest: [`packages/chain/addresses.4663.yaml`](packages/chain/addresses.4663.yaml).

| Role | Address | Explorer |
|---|---|---|
| Uniswap v4 Universal Router | `0x204FAca1764B154221e35c0d20aBb3c525710498` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x204FAca1764B154221e35c0d20aBb3c525710498) |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x000000000022D473030F116dDEE9F6B43aC78BA3) |
| Uniswap v4 PoolManager | `0x8366a39CC670B4001A1121B8F6A443A643e40951` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x8366a39CC670B4001A1121B8F6A443A643e40951) |
| Uniswap v4 Quoter | `0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94) |
| Pons Factory | `0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e) |
| Pons v4 Hook | `0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044) |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xcA11bde05977b3631167028862bE2a173976CA11) |

| Path | What is there |
|---|---|
| [`apps/edge`](apps/edge) | The live server: pluggable chain registry (`apps/edge/src/chains`), SQLite WAL persistence, checks, holder quality, top traders P&L, pre-call check, smart early-buyer indexer, WS deltas, MCP, and API |
| [`apps/web`](apps/web) | The terminal (React, Vite) |
| [`apps/landing`](apps/landing) | Marketing landing, `/docs`, and `/whitepaper` |
| [`packages/chain`](packages/chain) | Chain profiles, launchpad decoders, `eth_call` sell-check simulation, metered RPC client |
| [`packages/playbooks`](packages/playbooks) | Deterministic rules behind each verdict |
| [`packages/shared`](packages/shared) | API contracts, EKO score math, and feature flags |
| [`docs`](docs) | Architecture, design, performance, and security notes |

Other apps (`apps/server`, `apps/indexer`, `apps/engines`) and `contracts/` (`ReceiptsRegistry`) belong to an earlier,
larger multi-service design kept in the workspace for tests; they are intentionally not deployed or used by the live
`ekoterminal.com` service.

## Running it

Requires Node.js 22.12 or newer and pnpm 11.5.1.

```sh
pnpm install --frozen-lockfile
pnpm --filter @eko/web build                   # the terminal the edge serves
pnpm --filter @eko/edge start                 # http://localhost:8080, on Elysium's public RPC

# The same for Robinhood Chain
VITE_EKO_CHAIN=robinhood pnpm --filter @eko/web build
EKO_CHAIN=robinhood pnpm --filter @eko/edge start
pnpm --filter @eko/edge test
```

The edge's settings are listed at the top of [`apps/edge/src/main.ts`](apps/edge/src/main.ts).

## Updates

Optional modules ship behind feature flags (see [`docs/FLAGS.md`](docs/FLAGS.md)) and are mirrored here only once
enabled on a live deployment.

## Security

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## Licence

EKO is source-available under the [PolyForm Noncommercial Licence 1.0.0](LICENSE). You may read, run, change and share
it for any **non-commercial** purpose: personal use, study, research, hobby projects, and use by charities, schools
and public bodies. **Commercial use is not permitted** under this licence; to ask about it, open an issue.

Third-party code keeps its own licence: the libraries under `contracts/lib` and every dependency (see [NOTICE](NOTICE)).

<sub>Built on Robinhood Chain and Elysium. EKO is not affiliated with, endorsed by, or officially connected with
Robinhood Markets, Inc., Kinetiq or Hyperliquid, or with the projects whose tokens it rates.</sub>
