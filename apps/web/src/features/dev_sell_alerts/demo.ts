import type { Alert } from '@eko/shared';
import type { FeatureDemo } from '../../features';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { ledgerTx, looksTyped, type CoinLedger } from '../../mocks/demo/ledger';
import { DEMO_NATIVE_USD, demoMarket } from '../../mocks/demo/positions';
import { pick } from '../../lib/chain';
import { amount, DEFAULT_RULES, mainRole, pct, ROLES, SettingsSchema, type CoinSell, type CoinSells, type DevSellSettings, type InsiderRole } from './model';

/**
 * Data for mock mode (VITE_MOCKS=1 VITE_FLAGS=dev_sell_alerts), shown in update films once the feature is live, so
 * nothing visible may read as made up. Every coin's sells are its ledger's (mocks/demo/ledger.ts), the same buys and
 * sells its launch map, top traders and wallet tags show: the coin page lists the dev's and insiders' sells, and the
 * account's alerts are the ones the edge's rules (events.ts) raise on the coins it watches or holds. Six of those coins
 * sold recently, one story each: the dev dumping WREN, two FERN snipers, the TORCH dev trimming, three REEF bundle
 * wallets, a wallet the ONYX dev paid, and the BLOOM dev selling everything. The newest alert arrives on the alerts
 * channel when the page opens. Loaded only in mock mode.
 */

/** The native coin: ETH on Robinhood Chain, HYPE on Elysium. */
const NATIVE = pick({ robinhood: 'ETH', elysium: 'HYPE' });
const RECENT = 20;

/** Hex that looks like an address or hash: no character four times in a row, no four characters seen twice. */
export const patterned = looksTyped;

type Reason = 'watched' | 'bag';
/** The coins this account watches or holds. */
const ACCOUNT: Record<string, Reason> = { WREN: 'watched', FERN: 'watched', TORCH: 'bag', REEF: 'watched', ONYX: 'bag', BLOOM: 'watched', FROG: 'watched', GHOST: 'watched' };
interface Sell { role: InsiderRole; soldShare: number; ofPosition: number; heldShare: number; native: number }
interface Scenario { symbol: string; level: 'monitor' | 'danger'; reason: Reason; group: 'dev' | 'insiders'; minutes?: number; sells: Sell[] }
const ROLE_WORDS: Record<Exclude<InsiderRole, 'dev'>, [string, string]> = {
  sniper: ['sniper wallet', 'sniper wallets'], bundle: ['bundled wallet', 'bundled wallets'], linked: ['wallet tied to the dev', 'wallets tied to the dev'],
};
const total = (s: Scenario, f: (x: Sell) => number) => s.sells.reduce((n, x) => n + f(x), 0);

/** The title and body as the edge writes them (apps/edge/src/features/dev_sell_alerts/events.ts). */
export function demoText(s: Scenario): { title: string; body: string } {
  const why = s.reason === 'watched' ? 'You watch this coin.' : 'Your wallet holds this coin.';
  const native = amount(total(s, x => x.native)), span = s.minutes ? ` in ${s.minutes} ${s.minutes === 1 ? 'minute' : 'minutes'}` : '';
  const soldShare = total(s, x => x.soldShare), heldShare = total(s, x => x.heldShare);
  const ofPosition = s.sells.every(x => x.ofPosition >= 0.995) ? 1 : total(s, x => x.soldShare) / total(s, x => x.soldShare / x.ofPosition);
  const all = ofPosition >= 0.995, share = all ? 'all' : pct(ofPosition);
  if (s.group === 'dev') return { title: `Dev sold ${share} of their $${s.symbol}${span} (${native} ${NATIVE})`,
    body: `That is ${pct(soldShare)} of supply. ${heldShare > 0 ? `They still hold ${pct(heldShare)} of supply.` : 'They hold none of it now.'} ${why} Check the coin before you trade.` };
  const n = s.sells.length, word = ROLE_WORDS[s.sells[0]!.role as Exclude<InsiderRole, 'dev'>][n === 1 ? 0 : 1];
  return { title: `${n === 1 ? `A ${word}` : `${n} ${word}`} sold ${pct(soldShare)} of supply${span}`,
    body: `${n === 1 ? 'It' : 'They'} sold ${all ? 'everything' : `${share} of what`} ${n === 1 ? 'it' : 'they'} held, for ${native} ${NATIVE}. ${why} Check the coin before you trade.` };
}

/** A coin's dev and insider sells, newest first, as the coin page lists them (from 0.1% of supply; the dev's always). */
export function coinSells(address: string): { rows: CoinSell[]; ledger: CoinLedger } | undefined {
  const m = demoMarket(address);
  if (!m) return undefined;
  const rows = m.ledger.sells.filter(x => x.roles.includes('dev') || x.pct >= 0.1).map((x): CoinSell => {
    const usd = x.pct / 100 * m.supply * m.priceAt(x.sec) * (1 - m.sellTax);
    return { wallet: x.wallet.toLowerCase() as CoinSell['wallet'], roles: ROLES.filter(r => x.roles.includes(r)), soldShare: x.pct / 100, ofPosition: x.ofBag,
      heldShare: x.heldAfterPct / 100, native: Number((usd / DEMO_NATIVE_USD).toPrecision(4)), usd: Math.round(usd * 100) / 100,
      ts: m.launchTs + Math.floor(x.sec), tx: ledgerTx(`${x.wallet}:${x.sec}:sell`) };
  });
  return { rows: rows.reverse(), ledger: m.ledger };
}

/** The alerts the edge's rules raise on a coin: a group's sells within 5 minutes added up, from 1% of supply and 10% of what the sellers held. */
function coinAlerts(address: string, reason: Reason): Alert[] {
  const c = coinSells(address);
  if (!c) return [];
  const symbol = createRadarCard(address)!.identity.symbol, coin = c.ledger.coin.toLowerCase(), out: Alert[] = [];
  // The dev on its own; insiders by their role, so each alert names who sold.
  const groups = new Map<InsiderRole, CoinSell[]>();
  for (const r of [...c.rows].reverse()) { const role = mainRole(r.roles); groups.set(role, [...(groups.get(role) ?? []), r]); }
  for (const [role, sells] of groups) {
    let before: { ts: number; level: string } | null = null;
    for (let i = 0; i < sells.length;) {
      const start = sells[i]!, window = sells.slice(i).filter(x => x.ts - start.ts <= DEFAULT_RULES.windowSec);
      i += window.length;
      // One line per wallet: what it sold in the window, of what it held before its first sell there.
      const byWallet = new Map<string, Sell & { first: CoinSell; usd: number }>();
      for (const x of window) {
        const was = byWallet.get(x.wallet);
        if (was) Object.assign(was, { soldShare: was.soldShare + x.soldShare, heldShare: x.heldShare, native: was.native + x.native, usd: was.usd + (x.usd ?? 0) });
        else byWallet.set(x.wallet, { role, soldShare: x.soldShare, ofPosition: x.ofPosition, heldShare: x.heldShare, native: x.native, first: x, usd: x.usd ?? 0 });
      }
      const lines = [...byWallet.values()].map(l => ({ ...l, ofPosition: Math.min(1, l.soldShare / (l.first.soldShare / l.first.ofPosition)) }));
      const sold = lines.reduce((n, l) => n + l.soldShare, 0), bags = lines.reduce((n, l) => n + l.soldShare / l.ofPosition, 0);
      if (sold < DEFAULT_RULES.minSupplyShare || sold / bags < DEFAULT_RULES.minPositionShare) continue;
      const dev = role === 'dev', level = sold >= DEFAULT_RULES.dangerSupplyShare || (dev && sold / bags >= DEFAULT_RULES.devDangerPosition) ? 'danger' : 'monitor';
      const last = window.at(-1)!;
      if (before && last.ts - before.ts < DEFAULT_RULES.cooldownSec && !(level === 'danger' && before.level !== 'danger')) continue;
      before = { ts: last.ts, level };
      const scenario: Scenario = { symbol: symbol.text, level, reason, group: dev ? 'dev' : 'insiders',
        ...(lines.length > 1 ? { minutes: Math.max(1, Math.ceil((last.ts - start.ts) / 60)) } : {}), sells: lines.sort((a, b) => a.first.ts - b.first.ts) };
      const { title, body } = demoText(scenario), main = lines.reduce((a, b) => b.soldShare > a.soldShare ? b : a, lines[0]!);
      out.push({ id: `dev_sell:${coin}:${scenario.group}:${start.tx}`, ts: new Date(last.ts * 1000).toISOString(), kind: 'dev_sell', level, coin: coin as Alert['coin'],
        wallet: main.first.wallet as Alert['wallet'], sizeUsd: Math.round(lines.reduce((n, l) => n + l.usd, 0) * 100) / 100, symbol, title, body, url: `/coin/${coin}`, read: false });
    }
  }
  return out;
}

/** The account's recent alerts, newest first. */
export function demoAlerts(): Alert[] {
  const rows = createRadarRows();
  return Object.entries(ACCOUNT).flatMap(([symbol, reason]) => {
    const row = rows.find(r => r.symbol.text === symbol && r.launchpad === 'pons');
    return row ? coinAlerts(row.address, reason) : [];
  }).sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, RECENT);
}

/** The coin page's answer: the coin's sells, the dev's in one line, and how many insiders EKO found. */
export function coinView(address: string): CoinSells {
  const c = coinSells(address), ledger = c?.ledger;
  const insiders: CoinSells['insiders'] = { dev: 1 };
  for (const w of ledger?.wallets ?? []) if (w.roles.length && !w.roles.includes('dev')) { const r = mainRole(ROLES.filter(x => w.roles.includes(x))); insiders[r] = (insiders[r] ?? 0) + 1; }
  return { version: 2, coin: (ledger?.coin ?? address).toLowerCase() as CoinSells['coin'], asOfBlock: 0, native: NATIVE, minShare: 0.001, rows: c?.rows ?? [],
    dev: { wallet: (ledger?.deployer ?? createRadarCard(address)?.identity.deployer ?? address).toLowerCase() as CoinSells['coin'],
      soldShare: (ledger?.dev.soldPct ?? 0) / 100, sells: ledger?.dev.sells.length ?? 0 },
    insiders, unavailable: [] };
}

export function createDevSellDemo() {
  let settings: DevSellSettings = { watched: true, bags: true };
  const alerts = demoAlerts();
  const demo: FeatureDemo = {
    fetch({ method, route, body }) {
      if (route === '/dev-sell-alerts' && method === 'GET') return { body: { settings, recent: alerts, rules: DEFAULT_RULES } };
      if (route === '/dev-sell-alerts/settings' && method === 'PUT') {
        const parsed = SettingsSchema.safeParse(body);
        if (!parsed.success) return { status: 400, body: { error: 'bad_request', message: 'Send watched and bags, each true or false.' } };
        settings = parsed.data; return { body: settings };
      }
      const coin = /^\/v2\/coins\/(0x[0-9a-fA-F]{40})\/dev-sells$/.exec(route);
      if (coin && method === 'GET') return { body: coinView(coin[1]!) };
      return undefined;
    },
    channel(ch, push) {
      if (ch !== 'alerts' || !alerts[0]) return undefined;
      // The newest alert, once: the coins' sells are their ledgers', so nothing new happens while the page is open.
      push('alert', alerts[0]);
      return () => {};
    },
  };
  return demo;
}

export default createDevSellDemo();
