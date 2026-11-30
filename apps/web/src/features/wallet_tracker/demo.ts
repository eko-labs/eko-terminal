import type { Alert } from '@eko/shared';
import type { FeatureDemo } from '../../features';
import { createRadarRows } from '../../mocks/demo/radar';
import { pick } from '../../lib/chain';
import { asUntrusted, MAX_SIGNED_IN, parseWallet, cleanNickname, shortAddress, type FeedRow } from './model';

/**
 * Data for mock mode (VITE_MOCKS=1 VITE_FLAGS=wallet_tracker), shown in update films once the feature is live, so
 * nothing visible may read as made up: three tracked wallets (randomly generated addresses, plain nicknames) trading
 * the mock radar's Pons coins, sized in the native coin and USD, a new trade every few seconds, and an alert when the
 * wallet with alerts on buys. Loaded only in mock mode (features.ts `demo`).
 */
export const DEMO_TICK_MS = 4000;
const HISTORY = 14, FEED_ROWS = 100;

/** Randomly generated addresses (no one's wallet). */
export const DEMO_WALLETS = [
  { wallet: '0x8d1129f4ce470f6672c9a076c486b199fbcd53bd', nickname: 'Early buyer', alerts: true },
  { wallet: '0x53a707eccaf0d2ed7c903fc2016f4d834200f5d1', nickname: 'Night desk', alerts: false },
  { wallet: '0x8df2f77f3873447edc25d4bfada5af280203eaab', nickname: 'Big sizes', alerts: false },
];

/** Six Pons coins from the mock radar (their coin pages exist in mock mode), two per verdict level, alternating. */
const DEMO_COINS = ['FROG', 'TIDE', 'KITE', 'HALO', 'DRIP', 'RUNE'];
function demoCoins() {
  const rows = createRadarRows();
  return DEMO_COINS.flatMap(symbol => rows.filter(r => r.symbol.text === symbol && r.launchpad === 'pons').slice(0, 1))
    .map(r => ({ address: r.address, symbol: r.symbol, verdict: r.verdict }));
}
/** The native coin in USD for sizes: ETH on Robinhood Chain, HYPE on Elysium. */
const NATIVE_USD = pick({ robinhood: 3150, elysium: 31 });
/** A transaction hash that looks like one, the same for the same trade. */
const txHash = (k: number) => `0x${[1, 2, 3, 4, 5, 6, 7, 8].map(s => Math.floor(mix(k, 100 + s) * 2 ** 32).toString(16).padStart(8, '0')).join('')}`;

/** A small deterministic hash, so trade k always looks the same. */
const mix = (k: number, salt: number) => { let t = Math.imul(k + 1, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca77); t = Math.imul(t ^ (t >>> 16), 0x21f0aaad); t = Math.imul(t ^ (t >>> 15), 0x735a2d97); return ((t ^ (t >>> 15)) >>> 0) / 4294967296; };

export function createWalletTrackerDemo(now: () => number = () => Date.now()) {
  const startedAt = now(), coins = demoCoins();
  let tracked = DEMO_WALLETS.map(w => ({ ...w, createdAt: Math.floor(startedAt / 1000) - 3600 }));

  /** Trade k: every third one is a buy by the first wallet (alerts on); the others spread over the rest. */
  const trade = (k: number, wallets: readonly string[]): FeedRow | null => {
    if (!wallets.length) return null;
    const first = k % 3 === 0, rest = wallets.length > 1 ? wallets.slice(1) : wallets;
    const wallet = first ? wallets[0]! : rest[Math.floor(k / 3) % rest.length]!;
    // One trade in three is a sell; the coins cycle through the verdict levels.
    const coin = coins[k % coins.length]!, side = first || k % 3 === 2 ? 'buy' : 'sell';
    // About 0.01 to 1.5 of the native coin, mostly small.
    const native = Number((0.01 + mix(k, 3) ** 2 * 1.5).toPrecision(3)), usd = Math.round(native * NATIVE_USD * 100) / 100;
    return { wallet: wallet as FeedRow['wallet'], coin: coin.address as FeedRow['coin'], symbol: coin.symbol, side, native, usd,
      ts: Math.floor((startedAt + (k - HISTORY) * DEMO_TICK_MS * (k < HISTORY ? 30 : 1)) / 1000), tx: txHash(k),
      verdict: coin.verdict };
  };
  /** How many trades exist by now: some history, then one per tick. */
  /** Signed-in order for the generator: wallets with alerts on first, so their buys come often. */
  const ordered = () => [...tracked].sort((a, b) => Number(b.alerts) - Number(a.alerts)).map(w => w.wallet);
  const count = () => HISTORY + 1 + Math.max(0, Math.floor((now() - startedAt) / DEMO_TICK_MS));
  const feed = (wallets: readonly string[], names?: Map<string, string>) => {
    const rows: FeedRow[] = [];
    for (let k = count() - 1; k >= 0 && rows.length < FEED_ROWS; k--) {
      const row = trade(k, wallets);
      if (row) rows.push(names ? { ...row, nickname: asUntrusted(names.get(row.wallet) ?? '') } : row);
    }
    return rows;
  };
  const item = (w: (typeof tracked)[number]) => ({ wallet: w.wallet, nickname: asUntrusted(w.nickname), alerts: w.alerts, createdAt: w.createdAt });
  const alertOf = (row: FeedRow): Alert => {
    const name = tracked.find(w => w.wallet === row.wallet)?.nickname || shortAddress(row.wallet);
    return { id: `wallet_trade:${row.tx}`, ts: new Date(row.ts * 1000).toISOString(), kind: 'wallet_trade', coin: row.coin, wallet: row.wallet,
      ...(row.usd !== null ? { sizeUsd: row.usd } : {}), symbol: row.symbol, title: `Tracked wallet ${name} bought`,
      body: `It bought about $${Math.round(row.usd ?? 0).toLocaleString('en-US')} of this coin. Check the coin before you trade.`, url: `/coin/${row.coin}`, read: false };
  };

  const demo: FeatureDemo = {
    fetch({ method, route, query, body }) {
      if (route === '/tracked-wallets' && method === 'GET') return { body: { items: tracked.map(item), limit: MAX_SIGNED_IN } };
      if (route === '/tracked-wallets' && method === 'POST') {
        const b = (body ?? {}) as { wallet?: unknown; nickname?: unknown; alerts?: unknown }, parsed = parseWallet(String(b.wallet ?? ''));
        if ('error' in parsed) return { status: 400, body: { error: 'bad_request', message: parsed.error } };
        const entry = { wallet: parsed.wallet, nickname: cleanNickname(String(b.nickname ?? '')), alerts: b.alerts === true, createdAt: Math.floor(now() / 1000) };
        const existing = tracked.find(w => w.wallet === entry.wallet);
        if (!existing && tracked.length >= MAX_SIGNED_IN) return { status: 400, body: { error: 'limit_reached', message: `You can track up to ${MAX_SIGNED_IN} wallets. Remove one to add another.` } };
        tracked = [existing ? { ...entry, createdAt: existing.createdAt } : entry, ...tracked.filter(w => w.wallet !== entry.wallet)];
        return { body: item(tracked[0]!) };
      }
      const del = /^\/tracked-wallets\/(0x[0-9a-fA-F]{40})$/.exec(route);
      if (del && method === 'DELETE') { tracked = tracked.filter(w => w.wallet !== del[1]!.toLowerCase()); return { body: { ok: true } }; }
      if (route === '/tracked-wallets/feed' && method === 'GET') {
        const visitor = query.get('wallets');
        if (visitor !== null) return { body: { rows: feed(visitor.split(',').map(w => w.toLowerCase()).filter(Boolean).slice(0, 3)) } };
        return { body: { rows: feed(ordered(), new Map(tracked.map(w => [w.wallet, w.nickname]))) } };
      }
      return undefined;
    },
    channel(ch, push) {
      if (ch !== 'alerts') return undefined;
      // Each tick's trade; a buy by a wallet with alerts on becomes an alert, as on the edge. The latest one is there at once.
      const alerting = () => tracked.filter(w => w.alerts).map(w => w.wallet);
      const latest = () => { for (let k = count() - 1; k >= 0; k--) { const row = trade(k, ordered()); if (row?.side === 'buy' && alerting().includes(row.wallet)) return row; } return null; };
      let last = latest();
      if (last) push('alert', alertOf(last));
      const timer = setInterval(() => {
        const row = latest();
        if (row && row.tx !== last?.tx) { last = row; push('alert', alertOf(row)); }
      }, DEMO_TICK_MS);
      return () => clearInterval(timer);
    },
  };
  return demo;
}

export default createWalletTrackerDemo();
