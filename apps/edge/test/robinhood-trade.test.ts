import { describe, expect, it } from 'vitest';
import { decodeEventLog, decodeFunctionData, getAddress, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import { v4PoolId, type V4PoolKey } from '@eko/chain';
import { robinhoodChain } from '../src/chains/robinhood/index.js';
import { LONGXYZ, PANGEA } from '../src/chains/robinhood/profile.js';
import { universalRouterAbi } from '../src/chains/robinhood/trade.js';
import type { CoinState } from '../src/tracker.js';
import type { Assessment } from '../src/assess.js';
import { buildRobinhoodSwap, loadRobinhoodTradeAddresses, ponsBuyOut, ponsSellOut, robinhoodApprovals, robinhoodFill, type PonsCurveState, type RobinhoodRoute } from '../src/chains/robinhood/trade.js';

/**
 * Real trades on an anvil fork of Robinhood Chain (4663) at block 116,858,752 (2026-11-17), written by
 * scripts/robinhood/fork-trade.ts with FIXTURE_OUT: a ~$1 buy and a sell of half on FALMORA's open Pons curve and on
 * OBSYN's Pons graduation pool (Uniswap v4, Pons hook), signed by a throwaway key. Each case keeps the exact call that was
 * signed, its receipt, the curve state just before it, and the wallet's measured ETH and coin balance changes.
 */
interface Case {
  label: 'curve' | 'graduated'; side: 'buy' | 'sell'; route: RobinhoodRoute; wallet: Address;
  amountIn: string; minOut: string; deadline: string; tx: { to: Address; data: Hex; value: string };
  state: Record<keyof PonsCurveState, string | boolean> | null; quote: { expectedOut: string; priceImpactBps: number; feeBps: number };
  receipt: { status: Hex; logs: { address: string; topics: Hex[]; data: Hex }[] }; gas: string; ethDelta: string; coinDelta: string;
}
const cases: Case[] = [
  {"label":"curve","side":"buy","route":{"kind":"curve","curve":"0x4CC23d8fC6039Ae6BB58C5091C858a82bb759965","token":"0xC3b3CDAD88a37f75F1126f30a05766c4f4b97f39"},"wallet":"0x9f62160300A60A49729fB7acAa615Ed68639336B","amountIn":"556489127899733","minOut":"318023048567460644295171","deadline":"1794947952","tx":{"to":"0x4CC23d8fC6039Ae6BB58C5091C858a82bb759965","value":"556489127899733","data":"0x59a87bc10000000000000000000000000000000000000000000000000001fa1fb8ca32550000000000000000000000000000000000000000000043581062d1c7b41492030000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b"},"state":{"quoteReserve":"1680000000000000010","tokenReserve":"1000000000000000000000000000","sellable":"714285714285714285714285715","realQuote":"10","feeBps":"100","creatorTaxBps":"100","snipeTaxBps":"0","graduated":false,"readyToGraduate":false},"quote":{"expectedOut":"324513314864755759484869","priceImpactBps":3.24,"feeBps":200},"receipt":{"status":"0x1","logs":[{"address":"0xc3b3cdad88a37f75f1126f30a05766c4f4b97f39","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x0000000000000000000000004cc23d8fc6039ae6bb58c5091c858a82bb759965","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b"],"data":"0x0000000000000000000000000000000000000000000044b7e6ecac43f1398fc5"},{"address":"0x4cc23d8fc6039ae6bb58c5091c858a82bb759965","topics":["0xec36bf571f136799e8dc0b0b8bea4b04d8bd3d43de838aab0d5fc21d4cbfc455","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b"],"data":"0x0000000000000000000000000000000000000000000000000001fa1fb8ca32550000000000000000000000000000000000000000000044b7e6ecac43f1398fc50000000000000000000000000000000000000000000000000000050fad5e2e950000000000000000000000000000000000000000000000000000050fad5e2e95"}]},"gas":"136384013260172","ethDelta":"-692873141159905","coinDelta":"324513314864755759484869"},
  {"label":"curve","side":"sell","route":{"kind":"curve","curve":"0x4CC23d8fC6039Ae6BB58C5091C858a82bb759965","token":"0xC3b3CDAD88a37f75F1126f30a05766c4f4b97f39"},"wallet":"0x9f62160300A60A49729fB7acAa615Ed68639336B","amountIn":"162256657432377879742434","minOut":"261924056555021","deadline":"1794947952","tx":{"to":"0x4CC23d8fC6039Ae6BB58C5091C858a82bb759965","value":"0","data":"0xd04c698300000000000000000000000000000000000000000000225bf3765621f89cc7e20000000000000000000000000000000000000000000000000000ee37f2595e0d0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b"},"state":{"quoteReserve":"1680545359345341749","tokenReserve":"999675486685135244240515131","sellable":"713961200970849529954800846","realQuote":"545359345341749","feeBps":"100","creatorTaxBps":"100","snipeTaxBps":"0","graduated":false,"readyToGraduate":false},"quote":{"expectedOut":"267269445464308","priceImpactBps":1.62,"feeBps":200},"receipt":{"status":"0x1","logs":[{"address":"0xc3b3cdad88a37f75f1126f30a05766c4f4b97f39","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b","0x0000000000000000000000004cc23d8fc6039ae6bb58c5091c858a82bb759965"],"data":"0x00000000000000000000000000000000000000000000225bf3765621f89cc7e2"},{"address":"0x4cc23d8fc6039ae6bb58c5091c858a82bb759965","topics":["0x8113d738abdcb6b38357e9d53a54a7157861a09031b453651f0fe7fe151f59df","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b"],"data":"0x00000000000000000000000000000000000000000000225bf3765621f89cc7e20000000000000000000000000000000000000000000000000000f314845b30f40000000000000000000000000000000000000000000000000000027afc2047070000000000000000000000000000000000000000000000000000027afc204707"}]},"gas":"82474993227759","ethDelta":"184794452236549","coinDelta":"-162256657432377879742434"},
  {"label":"graduated","side":"buy","route":{"kind":"v4","key":{"currency0":"0x0000000000000000000000000000000000000000","currency1":"0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351","fee":0,"tickSpacing":200,"hooks":"0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044"},"token":"0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351"},"wallet":"0x9f62160300A60A49729fB7acAa615Ed68639336B","amountIn":"556489127899733","minOut":"16240812501510180541314","deadline":"1794947952","tx":{"to":"0x204FAca1764B154221e35c0d20aBb3c525710498","value":"556489127899733","data":"0x3593564c000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000006afcbb7000000000000000000000000000000000000000000000000000000000000000011000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000380000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000003060c0e000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002600000000000000000000000000000000000000000000000000000000000000180000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000005d992fa5b7da8efde5fd36d24e81097ed6ad4351000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c8000000000000000000000000e5e702641ea86f4ae6cc3cdaed2b886f976be04400000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000001fa1fb8ca32550000000000000000000000000000000000000000000003706a8cba9c6d879382000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001fa1fb8ca325500000000000000000000000000000000000000000000000000000000000000600000000000000000000000005d992fa5b7da8efde5fd36d24e81097ed6ad43510000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b0000000000000000000000000000000000000000000000000000000000000000"},"state":null,"quote":{"expectedOut":"16572257654602225042158","priceImpactBps":1.05,"feeBps":295},"receipt":{"status":"0x1","logs":[{"address":"0x8366a39cc670b4001a1121b8f6a443a643e40951","topics":["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f","0x9fe79f5726a87aa2758f14ba929e6fe4277a7718d6862aa039d61974c0542355","0x000000000000000000000000204faca1764b154221e35c0d20abb3c525710498"],"data":"0xfffffffffffffffffffffffffffffffffffffffffffffffffffe05e04735cdab00000000000000000000000000000000000000000000039db11983c9d03c97c900000000000000000000000000000000000015a3224679d5b5d3556d593208ae0000000000000000000000000000000000000000000006331c062631f59394ba000000000000000000000000000000000000000000000000000000000002a1700000000000000000000000000000000000000000000000000000000000000000"},{"address":"0x5d992fa5b7da8efde5fd36d24e81097ed6ad4351","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x0000000000000000000000008366a39cc670b4001a1121b8f6a443a643e40951","0x000000000000000000000000e5e702641ea86f4ae6cc3cdaed2b886f976be044"],"data":"0x00000000000000000000000000000000000000000000001b4ed30e83026e54db"},{"address":"0xe5e702641ea86f4ae6cc3cdaed2b886f976be044","topics":["0xc532c43b3423e14ef72748f1c8291238829ca0af8ba9b67975ad1483485a4b4d","0x9fe79f5726a87aa2758f14ba929e6fe4277a7718d6862aa039d61974c0542355"],"data":"0x0000000000000000000000005d992fa5b7da8efde5fd36d24e81097ed6ad435100000000000000000000000000000000000000000000000941c56009b2b8ed090000000000000000000000000000000000000000000000120d0dae794fb567d2"},{"address":"0x5d992fa5b7da8efde5fd36d24e81097ed6ad4351","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x0000000000000000000000008366a39cc670b4001a1121b8f6a443a643e40951","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b"],"data":"0x00000000000000000000000000000000000000000000038262467546cdce42ee"}]},"gas":"157953374470764","ethDelta":"-714442502370497","coinDelta":"16572257654602225042158"},
  {"label":"graduated","side":"sell","route":{"kind":"v4","key":{"currency0":"0x0000000000000000000000000000000000000000","currency1":"0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351","fee":0,"tickSpacing":200,"hooks":"0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044"},"token":"0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351"},"wallet":"0x9f62160300A60A49729fB7acAa615Ed68639336B","amountIn":"8286128827301112521079","minOut":"256842791354411","deadline":"1794947952","tx":{"to":"0x204FAca1764B154221e35c0d20aBb3c525710498","value":"0","data":"0x3593564c000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000006afcbb700000000000000000000000000000000000000000000000000000000000000003100b0c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000004600000000000000000000000000000000000000000000000000000000000000380000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000003060c0e000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002600000000000000000000000000000000000000000000000000000000000000180000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000005d992fa5b7da8efde5fd36d24e81097ed6ad4351000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c8000000000000000000000000e5e702641ea86f4ae6cc3cdaed2b886f976be04400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001c131233aa366e721770000000000000000000000000000000000000000000000000000e998df57802b00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000400000000000000000000000005d992fa5b7da8efde5fd36d24e81097ed6ad43510000000000000000000000000000000000000000000001c131233aa366e72177000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000002800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000400000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b0000000000000000000000000000000000000000000000000000e998df57802b"},"state":null,"quote":{"expectedOut":"262084480973889","priceImpactBps":0.51,"feeBps":295},"receipt":{"status":"0x1","logs":[{"address":"0x8366a39cc670b4001a1121b8f6a443a643e40951","topics":["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f","0x9fe79f5726a87aa2758f14ba929e6fe4277a7718d6862aa039d61974c0542355","0x000000000000000000000000204faca1764b154221e35c0d20abb3c525710498"],"data":"0x0000000000000000000000000000000000000000000000000000f59c2508ba96fffffffffffffffffffffffffffffffffffffffffffffe3ecedcc55c9918de8900000000000000000000000000000000000015a36abad06bab6e564fa31675f90000000000000000000000000000000000000000000006331c062631f59394ba000000000000000000000000000000000000000000000000000000000002a1710000000000000000000000000000000000000000000000000000000000000000"},{"address":"0xe5e702641ea86f4ae6cc3cdaed2b886f976be044","topics":["0xc532c43b3423e14ef72748f1c8291238829ca0af8ba9b67975ad1483485a4b4d","0x9fe79f5726a87aa2758f14ba929e6fe4277a7718d6862aa039d61974c0542355"],"data":"0x000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000274c2ee2ad3000000000000000000000000000000000000000000000000000004ca15b6d382"},{"address":"0x5d992fa5b7da8efde5fd36d24e81097ed6ad4351","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x0000000000000000000000009f62160300a60a49729fb7acaa615ed68639336b","0x0000000000000000000000008366a39cc670b4001a1121b8f6a443a643e40951"],"data":"0x0000000000000000000000000000000000000000000001c131233aa366e72177"},{"address":"0x0bd7d308f8e1639fab988df18a8011f41eacad73","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x0000000000000000000000000000000000000000000000000000000000000000","0x000000000000000000000000204faca1764b154221e35c0d20abb3c525710498"],"data":"0x0000000000000000000000000000000000000000000000000000ee5d4c63bc41"},{"address":"0x0bd7d308f8e1639fab988df18a8011f41eacad73","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x000000000000000000000000204faca1764b154221e35c0d20abb3c525710498","0x0000000000000000000000000000000000000000000000000000000000000000"],"data":"0x0000000000000000000000000000000000000000000000000000ee5d4c63bc41"}]},"gas":"195019131558762","ethDelta":"67065349415127","coinDelta":"-8286128827301112521079"}
];
const a = loadRobinhoodTradeAddresses();
const big = (s: string) => BigInt(s);
const state = (s: NonNullable<Case['state']>) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'boolean' ? v : BigInt(v)])) as unknown as PonsCurveState;
const swapAbi = parseAbi(['event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)']);

describe.each(cases.map(c => [`${c.label} ${c.side}`, c] as const))('fork trade: %s', (_, c) => {
  it('builds exactly the bytes that were signed and filled', () => {
    expect(c.receipt.status).toBe('0x1');
    const tx = buildRobinhoodSwap(c.route, c.side, big(c.amountIn), big(c.minOut), c.wallet, big(c.deadline), a);
    expect({ ...tx, value: tx.value.toString() }).toEqual(c.tx);
  });

  it('reads the fill the wallet actually got, to the wei, gas accounted for', () => {
    const fill = robinhoodFill(c.receipt, c.route, c.side, c.wallet)!;
    const ethSpent = -big(c.ethDelta) - big(c.gas);
    if (c.side === 'buy') {
      // The curve's CurveBuy logs the ETH it kept; a v4 buy leaves it to the integrator: the value, spent whole by SETTLE_ALL.
      if (c.route.kind === 'curve') expect(fill.filledIn).toBe(ethSpent);
      else { expect(fill.filledIn).toBeUndefined(); expect(big(c.tx.value)).toBe(ethSpent); }
      expect(fill.filledOut).toBe(big(c.coinDelta));
    } else {
      expect(fill.filledIn).toBe(-big(c.coinDelta));
      expect(fill.filledOut).toBe(-ethSpent);
    }
    // The quote, taken just before, matched the fill exactly.
    expect(big(c.quote.expectedOut)).toBe(c.side === 'buy' ? big(c.coinDelta) : -ethSpent);
  });

  it('needs exact approvals only to sell', () => {
    const approvals = robinhoodApprovals(c.route, c.side, big(c.amountIn), a, 0);
    expect(approvals.map(x => x.amount)).toEqual(c.side === 'buy' ? [] : c.route.kind === 'curve' ? [c.amountIn] : [c.amountIn, c.amountIn]);
  });
});

describe('fork trade evidence', () => {
  it('prices the curve with its integer math, matched to the wei', () => {
    for (const c of cases.filter(x => x.route.kind === 'curve')) {
      const s = state(c.state!);
      if (c.side === 'buy') expect(ponsBuyOut(s, big(c.amountIn)).tokens).toBe(big(c.coinDelta));
      else expect(ponsSellOut(s, big(c.amountIn)).out).toBe(big(c.ethDelta) + big(c.gas));
    }
  });

  it('shows the Pons hook fee: the pool Swap differs from what the wallet got, both ways', () => {
    for (const c of cases.filter(x => x.route.kind === 'v4')) {
      if (c.route.kind !== 'v4') continue;
      const id = v4PoolId(c.route.key).toLowerCase();
      const swaps = c.receipt.logs.filter(l => l.address.toLowerCase() === a.poolManager.toLowerCase())
        .map(l => decodeEventLog({ abi: swapAbi, topics: l.topics as [Hex, ...Hex[]], data: l.data }).args).filter(s => s.id.toLowerCase() === id);
      expect(swaps.length).toBe(1);
      const { amount0, amount1 } = swaps[0]!;
      if (c.side === 'buy') expect(amount1).toBeGreaterThan(big(c.coinDelta)); // the hook keeps part of the coin out
      else expect(amount0).toBeGreaterThan(big(c.ethDelta) + big(c.gas)); // and part of the ETH out
    }
  });

  it('refuses the fill for any other wallet', () => {
    for (const c of cases) expect(robinhoodFill(c.receipt, c.route, c.side, '0x00000000000000000000000000000000000AB0bA')).toBeNull();
  });
});

/** Synthetic venue cases: the fork fixtures above cover Pons only. */
const lowToken = getAddress('0x00000000000000000000000000000000000c0115');
const highToken = getAddress('0x1000000000000000000000000000000000000001');
const sampleWallet = getAddress('0x00000000000000000000000000000000000ab0ba');
function poolCoin(key: V4PoolKey, token = key.currency1): CoinState {
  return { token, key, poolId: v4PoolId(key), quote: key.currency0.toLowerCase() === token.toLowerCase() ? key.currency1 : key.currency0,
    launchpad: 'longxyz', creator: sampleWallet, launcher: LONGXYZ.airlock, manager: a.poolManager, graduated: false,
    flipped: key.currency0.toLowerCase() === token.toLowerCase(), supplyFromMints: true, supply: 10n ** 27n, configId: 0n,
    firstBuyIn: 0n, firstBuyOut: 0n, feeRecipient: zeroAddress, feeLocked: false, block: 1, ts: 1,
    tx: `0x${'01'.repeat(32)}`, trades: [], netHype: 0, sqrtPriceX96: 2n ** 96n, name: 'Sample Coin', symbol: 'SAMPLE', flows: [] };
}
const nativeKey = (hooks: Address): V4PoolKey => ({ currency0: zeroAddress, currency1: lowToken, fee: 0, tickSpacing: 60, hooks });
const acceptedPools = [
  { label: 'Pangea native ETH', coin: { ...poolCoin(nativeKey(PANGEA.hook)), launchpad: 'pangea' as const } },
  { label: 'Pons native ETH', coin: { ...poolCoin(nativeKey(a.ponsHook)), launchpad: 'pons' as const } },
  { label: 'hookless native ETH', coin: poolCoin(nativeKey(zeroAddress)) },
  { label: 'long.xyz native ETH', coin: poolCoin(nativeKey(LONGXYZ.hook)) },
  { label: 'long.xyz WETH < token', coin: poolCoin({ currency0: a.weth, currency1: highToken, fee: 0x800000, tickSpacing: 8, hooks: LONGXYZ.hook }) },
  { label: 'long.xyz token < WETH', coin: poolCoin({ currency0: lowToken, currency1: a.weth, fee: 0x800000, tickSpacing: 200, hooks: LONGXYZ.hook }, lowToken) },
];

describe('Robinhood venue hook and quote support', () => {
  const venue = robinhoodChain().trade;
  it.each(acceptedPools)('prechecks and routes $label with case-insensitive addresses', ({ coin }) => {
    expect(() => venue.precheck!(coin)).not.toThrow();
    expect(venue.route(coin, undefined)).toEqual({ kind: 'v4', key: coin.key, token: coin.token });
    const lower = { ...coin, token: coin.token.toLowerCase() as Address, key: { ...coin.key!,
      currency0: coin.key!.currency0.toLowerCase() as Address, currency1: coin.key!.currency1.toLowerCase() as Address, hooks: coin.key!.hooks.toLowerCase() as Address } };
    expect(() => venue.precheck!(lower)).not.toThrow();
    expect(venue.route(lower, undefined)).toEqual({ kind: 'v4', key: lower.key, token: lower.token });
    const checked = { key: coin.key } as Assessment;
    expect(venue.route({ ...coin, key: null }, checked)).toEqual({ kind: 'v4', key: coin.key, token: coin.token });
  });

  it.each(acceptedPools)('wires wallet output and exact approvals for $label', ({ coin }) => {
    const route = venue.route(coin, undefined), amountIn = 1000n, minOut = 900n, deadline = 1_800_000_000n;
    for (const side of ['buy', 'sell'] as const) {
      const tx = venue.build(route, side, amountIn, minOut, deadline, sampleWallet);
      expect(tx).toEqual(buildRobinhoodSwap(route, side, amountIn, minOut, sampleWallet, deadline, a));
      const { args: [commands] } = decodeFunctionData({ abi: universalRouterAbi, data: tx.data });
      const wrapped = coin.quote !== zeroAddress;
      expect(commands).toBe(side === 'buy' ? wrapped ? '0x0b10' : '0x10' : wrapped ? '0x100c' : '0x100b0c');
      expect(venue.approvals(route, side, amountIn, 2500)).toEqual(robinhoodApprovals(route, side, amountIn, a, 1000));
    }
  });

  it('refuses an unknown hook with HTTP 409 not_traded, including a key learned by the check', () => {
    const coin = poolCoin(nativeKey(highToken));
    const refusal = { code: 'not_traded', status: 409, message: expect.stringContaining('hook EKO does not trade through') };
    expect(() => venue.precheck!(coin)).toThrowError(expect.objectContaining(refusal));
    expect(() => venue.route({ ...coin, key: null }, { key: coin.key } as Assessment)).toThrowError(expect.objectContaining(refusal));
  });

  it.each(['MSTR', 'NVDA', 'USDG', undefined])('refuses a non-ETH/WETH quote (%s), naming its symbol when known', symbol => {
    const stock = getAddress('0x2000000000000000000000000000000000000001');
    const coin = poolCoin({ currency0: lowToken, currency1: stock, fee: 0x800000, tickSpacing: 8, hooks: LONGXYZ.hook }, lowToken);
    if (symbol) coin.quoteConverted = { kind: symbol === 'USDG' ? 'USDG' : 'stock_token', symbol, decimals: 18 };
    const refusal = { code: 'not_traded', status: 409,
      message: `EKO checks this coin, but its pool trades against ${symbol || 'another token'} rather than ETH/WETH.` };
    expect(() => venue.precheck!(coin)).toThrowError(expect.objectContaining(refusal));
    expect(() => venue.precheck!({ ...coin, key: null })).toThrowError(expect.objectContaining(refusal));
    expect(() => venue.route(coin, undefined)).toThrowError(expect.objectContaining(refusal));
  });

  it('uses the actual pool currencies even when quote metadata is stale', () => {
    const stock = getAddress('0x2000000000000000000000000000000000000001');
    const coin = poolCoin({ currency0: lowToken, currency1: stock, fee: 0x800000, tickSpacing: 8, hooks: LONGXYZ.hook }, lowToken);
    expect(() => venue.precheck!({ ...coin, quote: a.weth, quoteConverted: { kind: 'ETH', symbol: 'WETH', decimals: 18 } }))
      .toThrowError(expect.objectContaining({ code: 'not_traded', status: 409, message: expect.stringContaining('another token rather than ETH/WETH') }));
  });

  it('refuses a pool for another coin or an unsorted key', () => {
    const coin = acceptedPools[4]!.coin;
    expect(() => venue.route({ ...coin, token: sampleWallet }, undefined)).toThrowError(expect.objectContaining({ code: 'not_traded', status: 409 }));
    expect(() => venue.route({ ...coin, key: { ...coin.key!, currency0: coin.key!.currency1, currency1: coin.key!.currency0 } }, undefined))
      .toThrowError(expect.objectContaining({ code: 'not_traded', status: 409 }));
  });
});
