# Adding a New EVM Chain to `@eko/edge`

Each EKO edge deployment serves one chain selected by `EKO_CHAIN`. Core subsystems (`server.ts`, `mcp.ts`, `trade.ts`, `tracker.ts`, `service.ts`) talk strictly to `ChainAdapter` and `ChainProfile`, so adding a new EVM chain (e.g. Base `8453` or HyperEVM `999`) lives in one self-contained chain folder plus registry entries — no edits to `server.ts`, `mcp.ts`, or `trade.ts`.

## 1. Shared network metadata (`packages/shared`)

- Add the network entry (chain ID, native symbol, public RPC, explorer URL, Multicall3, canonical tokens) to `packages/shared/src/networks.ts`.
- Add the chain key and numeric chain ID to `ChainKey`, `CHAIN_KEYS`, `CHAIN_IDS`, and `CHAIN_NETWORK` in `packages/shared/src/chain.ts`.

## 2. Verified contract addresses (`packages/chain`)

- Create `packages/chain/addresses.<chainId>.yaml` (e.g. `addresses.8453.yaml` or `addresses.999.yaml`) containing every verified router, Permit2, PoolManager, Quoter, Multicall3, and launchpad factory/hook address with primary sources.
- `pnpm check:addresses` automatically scans every `packages/chain/addresses.<chainId>.yaml` and rejects any unverified `0x…` literal in source files.

## 3. Chain folder (`apps/edge/src/chains/<chain>/`)

Create a self-contained folder (mirror `elysium/` or `robinhood/`) implementing:

| File | Responsibility |
| --- | --- |
| `profile.ts` (or in `profiles.ts`) | `ChainProfile`: `key`, `id`, `native`, viem `chain`, `publicRpc`, `explorerUrl`, `explorerApi`, `blockTimeSec`, `tracker` (`chunk`, `backfillBlocks`, `activeQuote24h`), `publicRpm`, `historianFromBlock`, `playbooks`, `sniperBlocks`, `nearGradBps`, `price`, `venue`, `outcomeVersion`, `mcp`, `text`, and `launchpads`. |
| `events.ts` / `tracker.ts` | Launchpad log filters (`queries`, `swapManagers`), `isLaunch`, `apply`, `countsSwap`, `graduatesOnTrade`, and optional `quotedTrade` / `quoteNative` / `pooled`. |
| `probe.ts` / `assess.ts` | `excluded` holder addresses, `probe` (metadata, sell simulation, launch tips), and `facts` (`JudgeFacts`: anti-snipe window, fee, liquidity owner, hook review status, curve `runUp` or pool `backing`). |
| `trade.ts` | `TradeVenue`: `routers`, `spenders`, `permit2`, optional `precheck`, `route`, `quote`, `build`, `approvals`, and receipt `fill` parser. |
| `price.ts` | `NativeUsd` oracle (`price(rpc)`) returning native coin USD price (e.g. Hyperliquid mids or on-chain pool cross-check). |
| `index.ts` | Factory `<chain>Chain(registry, options): ChainAdapter` assembling the above plus `historian` (`HistorianSource`) and optional `rebase` / `graduates` / `missing` / `active`. |

## 4. Register the chain (`apps/edge/src/chains/registry.ts`)

Add one `.register(...)` call inside `defaultChainRegistry()`:

```ts
.register({
  key: 'base',
  profile: BASE_PROFILE,
  create: (flags) => baseChain(undefined, { moreLaunchpads: flags.has('more_launchpads') }),
})
```

Keys must match `/^[a-z][a-z0-9_-]{1,24}$/`, match `profile.key`, and declare a positive integer `profile.id`. Duplicate keys throw unless `{ replace: true }` is passed explicitly, and `resolveKey` refuses unknown `EKO_CHAIN` values instead of silently falling back.

## 5. Verification checklist

1. **Address & transport guard:** `pnpm check:addresses` (verifies all contract literals come from `addresses.<chainId>.yaml` and no raw viem transports bypass the metered RPC).
2. **Typecheck & unit tests:**
   ```sh
   pnpm --filter @eko/edge typecheck
   pnpm --filter @eko/edge test test/chain-registry.test.ts test/chains.test.ts
   ```
   Add chain-specific decoder, trade route, and profile tests under `apps/edge/test/`.
3. **Post-deploy verification:** add the chain's allowed router/spender keys to `scripts/verify-edge.mjs` and run:
   ```sh
   node scripts/verify-edge.mjs --chain <chain> --url <origin>
   ```
4. **Live monitoring:** add `<chain>` to `CHAINS` in `scripts/monitor-edge.mjs` and run:
   ```sh
   node scripts/monitor-edge.mjs --url <chain>=<origin>
   ```
