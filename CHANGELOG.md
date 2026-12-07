# Changelog

All notable changes to the live EKO deployment (`https://ekoterminal.com`, Robinhood Chain `4663`) are documented in this file.

## 2026-12-07 — Public Proof Packet, Scoreboard Explorer Links & Independent RPC Verifier

- **Public proof packet (`GET /v1/proof`):** Added a live verification endpoint exposing aggregate tracking/catch totals, methodology links, and the latest 15 block-pinned honeypot refusals with direct Blockscout token/block URLs and replay parameters; linked directly in `/v1/config`, `/docs` (**Proof & independent verification**), and the landing page.
- **Scoreboard explorer links & cohorts:** Enriched `/v1/scoreboard` (`honeypots_refused`, `honeypots_missed`, `calls`) rows with `explorerToken` and `explorerBlock` links and lowered the daily cohort swap floor to `swaps >= 2` to match traded-launch coverage on Robinhood Chain.
- **Standalone RPC catch verifier (`scripts/verify-catches.mjs`):** Added a zero-dependency Node script that independently verifies EKO's block-pinned honeypot refusals directly against Robinhood Chain's public RPC (`eth_chainId`, `eth_getBlockByNumber`, `eth_getCode`, ERC-20 `totalSupply`, and Pons curve bytecode).

## 2026-12-06 — Fast Wallet, Tradeable Radar, Coin Glance, Multi-Chain Registry & Trench Analytics

- **1-Click Tradeable Radar & holder filters:** Attached `realHolders` and `neverBoughtPct` summaries to Radar rows and added the 1-click **Tradeable** preset (hiding Danger coins, `< $1K` liquidity, and zero-trade coins), market-cap buckets, min real-holders chips (`25+`/`100+`), and **Clean holders (`< 35%` never-bought)** toggle.
- **Above-the-fold Coin glance tiles:** Added live **Real holders** (with never-bought badge) and **Top 5 P&L** (realized vs. paper split) tiles directly in the Coin header glance strip, scrolling straight to **Who's in**.
- **Client-side encrypted Fast Wallet (session burner):** Added an opt-in browser-only Fast Wallet in the trade panel encrypted with Web Crypto `PBKDF2-SHA256` (`250,000` iterations) + `AES-GCM-256`, memory-only unlocked key with 30-minute idle auto-lock, 1-click zero-popup guarded execution and local SIWE sign-in, PIN-gated export, and 1-click ETH withdrawal back to the connected main wallet. Zero server custody; no plaintext keys are persisted.
- **Pluggable multi-chain adapter registry:** Added `ChainRegistry` in `apps/edge/src/chains/registry.ts` and an adapter extension guide (`apps/edge/src/chains/README.md`) so future chains register cleanly without modifying core engine files.
- **Holder quality (`/v2/coins/:address/holder-quality`):** Added pure on-chain real (`≥ $10`) vs. dust (`< $10`) vs. never-bought/transferred-in holder breakdown and 24-point growth sparkline in the Coin **Who's in** tab (`e02f069`).
- **Top Traders Realized vs. Paper P&L (`/v2/coins/:address/top-traders`):** Enabled `top_traders` live on Robinhood Chain and added the **Cashed out vs. On paper** summary bar and per-trader realized/unrealized P&L columns (`e02f069`).
- **Pre-call check (`/v2/coins/:address/precall`):** Added on-chain timestamp scanner on `/scan/:id` and Coin **Who's in** showing wallets that bought before a timestamp and sold after (`e02f069`).
- **Source & verification discovery:** Exposed public repo, deterministic rules (`packages/playbooks`), score math, `/health`, and `/v1/scoreboard` links in `/v1/config`, MCP `coin_verdict`, and landing metadata (`71327f9`).
- **Security headers:** Added strict `Content-Security-Policy` (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin` on HTML responses in `apps/edge/src/server.ts` (`3a12591`).
- **MCP & config discovery:** Moved `mcp` and `trading` (including `quoteEndpoint: "/v1/trade/quote"`) near the top of `/v1/config`, promoted `guarded_quote` to position #2 in MCP `tools/list`, and added Robinhood Chain Blockscout explorer/holders links to `coin_verdict` and `guarded_quote` outputs (`dd8baf3`).
- **Landing live quote preview:** Wired a memoized read-only `POST /v1/trade/quote` simulation into the landing page Harness scene (`dd8baf3`).
- **Contract invariant & dependency hygiene:** Added `revokeBatch` permanence/verification invariants to `contracts/test/invariant/ReceiptsRegistry.invariant.t.sol`, pinned exact runtime versions for `fastify`, `@fastify/*`, `zod`, and `ws`, and published Robinhood Chain router/spender explorer links in `README.md` (`3a12591`).

## 2026-12-04 — Security Hardening (`audit-2026-12-04-robinhood`, `a2571ae`)

- Upgraded `ws` to `8.23.0` (resolving `GHSA-37g9-w4hg-h9qr`; `0` High/Critical production advisories).
- Hardened `/v2/pairs?stage=` validation, WebSocket cookie parsing/slow-consumer eviction/inbound flood limits, per-IP `smart-buyers` memoization and rate limiting, shared anonymous quote throttling and isolated `anonRpc` sub-budgeting, Multicall3-batched `readPonsCurve`, Robinhood Chain v3 TWAP/active-depth oracle guards, `WatchStream` waiter cleanup, and bounded `graduateHistoryPaged` replay.
- Added 25 security regression tests across `audit-hardening.test.ts`, `guarded-quote-limits.test.ts`, and `robinhood-oracle-hardening.test.ts`.
- Added public walletless `guarded_quote` MCP tool and `/v1/config` `mcp`/`trading.quoteEndpoint` metadata (`031a251`, `48d4b22`).
- Added short contract addresses to coin rows/cards and thin-liquidity score capping (`< $50` liquidity capped at 72).

## 2026-12-03 — Terminal & Streaming Upgrades (`a0c52c5`, `0d5677a`)

- Added repeat early-buyer badges (`★ N`) and `Smart buyers` filter on Radar and Pairs.
- Added live WebSocket coin ticks (`coin:<addr>`) and throttled flow channels (`flow:<addr>`).
- Added 1-click dithered 1200×630 EKO Proof Card PNG export and bounded hot-caches for coin candles/flow.

## 2026-11-15 — Initial Elysium Audit Baseline (`audit-2026-11-15-elysium`)

- Established `apps/edge` single-service architecture with block-stamped verdicts, SQLite WAL persistence, and read-only buy-then-sell simulation.
