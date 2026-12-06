# Changelog

All notable changes to the live EKO deployment (`https://ekoterminal.com`, Robinhood Chain `4663`) are documented in this file.

## 2026-12-06 — Hardening, CSP, Discovery & Audit Parity

- **Security headers:** Added strict `Content-Security-Policy` (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin` on HTML responses in `apps/edge/src/server.ts`.
- **MCP & config discovery:** Moved `mcp` and `trading` (including `quoteEndpoint: "/v1/trade/quote"`) near the top of `/v1/config`, promoted `guarded_quote` to position #2 in MCP `tools/list`, and added Robinhood Chain Blockscout explorer/holders links to `coin_verdict` and `guarded_quote` outputs (`dd8baf3`).
- **Landing live quote preview:** Wired a memoized read-only `POST /v1/trade/quote` simulation into the landing page Harness scene (`dd8baf3`).
- **Contract invariant & dependency hygiene:** Added `revokeBatch` permanence/verification invariants to `contracts/test/invariant/ReceiptsRegistry.invariant.t.sol`, pinned exact runtime versions for `fastify`, `@fastify/*`, `zod`, and `ws`, and published Robinhood Chain router/spender explorer links in `README.md`.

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
