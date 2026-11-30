<p align="center">
  <a href="https://ekoterminal.com"><img src=".github/banner.webp" alt="EKO: a trench terminal for Robinhood Chain" width="100%"></a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licence: PolyForm Noncommercial 1.0.0" src="https://img.shields.io/badge/licence-PolyForm%20Noncommercial%201.0.0-4EB7FA?style=flat-square"></a>
  <a href="#licence"><img alt="Non-commercial use only" src="https://img.shields.io/badge/use-non--commercial%20only-F0445A?style=flat-square"></a>
  <a href="https://ekoterminal.com"><img alt="Live at ekoterminal.com" src="https://img.shields.io/badge/live-ekoterminal.com-19D99F?style=flat-square"></a>
  <img alt="Chain: Robinhood Chain" src="https://img.shields.io/badge/chain-Robinhood%20Chain%20(4663)-0C1A2B?style=flat-square">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-2F95FF?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Node 22.12 or newer" src="https://img.shields.io/badge/node-%E2%89%A522.12-6F8499?style=flat-square&logo=node.js&logoColor=white">
</p>

**EKO** watches every new token on its chain and tells you, before you buy, whether you could sell it again. Each
launch gets a buy-then-sell simulation against its real bonding curve or pool, a read of who holds it and what its
deployer can still change, and a verdict (**Clear**, **Monitor** or **Danger**) with a receipt of what was checked, at
which block.

Live at [ekoterminal.com](https://ekoterminal.com) on Robinhood Chain (4663), native ETH. It scans Pons, Pangea and
long.xyz launches on their bonding curves and Uniswap v4 pools (trading routes supported native-ETH Pons curves and
Pons-linked v4 pools). The same code can also run for Elysium (99901, native HYPE, Montra and the other Elysium
launchpads); that deployment is paused.

> Not financial advice. A verdict describes buyer risk at one block; it is not a recommendation to buy.

## What it does

| | |
|---|---|
| **Radar** | Live coins ranked by the last hour's trading, each with its verdict and the cost of getting in and out at $1,000. |
| **New pairs** | Launches in three columns: New, About to graduate and Graduated, with progress to graduation. |
| **Coin pages** | Chart and trades, the sell check, top holders and bundles, the deployer's powers and past launches. |
| **Scan** | Paste any token address for a check. |
| **Trading** | Connect a wallet and buy or sell from the coin page, with the check run again before each trade. |
| **Scoreboard** | Every call EKO has made, and what happened to the coin after. |

## How it works

The live site is one service, [`apps/edge`](apps/edge): it follows its chain's head, keeps recent launches in
memory, runs the checks and serves the web app ([`apps/web`](apps/web)). The same image builds for either chain:
`EKO_CHAIN` (`elysium` or `robinhood`) picks it at start-up, and the web app and landing are built for it.

| Path | What is there |
|---|---|
| [`apps/edge`](apps/edge) | The live server: chain tracker, checks, graduation, the read API |
| [`apps/web`](apps/web) | The terminal (React, Vite) |
| [`packages/chain`](packages/chain) | Both chains' contracts, launchpad decoders, the sell-check simulation, the metered RPC client |
| [`packages/playbooks`](packages/playbooks) | The rules behind each verdict |
| [`packages/receipts-verifier`](packages/receipts-verifier) | Checks a verdict's receipt independently |
| [`packages/shared`](packages/shared) | API contracts and feature flags |
| [`contracts`](contracts) | Solidity: the receipts registry (not yet deployed) |
| [`docs`](docs) | Architecture, design and security notes |

Other apps (`apps/server`, `apps/indexer`, `apps/engines` and the rest) are the earlier, larger deployment and are not
used by the live site.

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

Features still to come ship behind flags (see [`docs/FLAGS.md`](docs/FLAGS.md)), and land here as they go live:
leaderboards, referrals, paid plans, Loop Lab backtests, research, perps and Arena.

## Security

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## Licence

EKO is source-available under the [PolyForm Noncommercial Licence 1.0.0](LICENSE). You may read, run, change and share
it for any **non-commercial** purpose: personal use, study, research, hobby projects, and use by charities, schools
and public bodies. **Commercial use is not permitted** under this licence; to ask about it, open an issue.

Third-party code keeps its own licence: the libraries under `contracts/lib` and every dependency (see [NOTICE](NOTICE)).

<sub>Built on Robinhood Chain and Elysium. EKO is not affiliated with, endorsed by, or officially connected with
Robinhood Markets, Inc., Kinetiq or Hyperliquid, or with the projects whose tokens it rates.</sub>
