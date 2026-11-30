import { mainRole, type InsiderRole, type InsiderSell } from '../../insiders.js';

/**
 * When insiders' sells become an alert. Pure. Sells are added up per coin and group (the dev alone, or the other
 * insiders together) over a short window, so a dump split over several transactions or wallets reads as one event and a
 * crumb never alerts on its own.
 *
 * An event fires once the window's sells reach BOTH minimums: MIN_SUPPLY_SHARE of supply (as EKO's dev_dump rule: a
 * dump is at least 1% of supply) and MIN_POSITION_SHARE of what the sellers held right before. Its level is Danger at
 * DANGER_SUPPLY_SHARE of supply, or when the dev sold DEV_DANGER_POSITION or more of what it held; Monitor otherwise.
 * The sells in an event are not counted again.
 */
export const RULES = Object.freeze({
  /** Sells by the same group within this many seconds are added up. */
  windowSec: 300,
  minSupplyShare: 0.01,
  minPositionShare: 0.1,
  dangerSupplyShare: 0.05,
  devDangerPosition: 0.5,
});

export type SellGroup = 'dev' | 'insiders';
export type SellLevel = 'monitor' | 'danger';
export interface SellEvent {
  coin: string; group: SellGroup; level: SellLevel; sells: InsiderSell[];
  /** Distinct sellers, oldest sell first. */
  wallets: string[];
  soldShare: number; ofPosition: number; heldShare: number; native: number;
  firstTs: number; lastTs: number; firstTx: string;
  /** Sellers per main role. */
  roles: Partial<Record<InsiderRole, number>>;
}

export const groupOf = (s: Pick<InsiderSell, 'roles'>): SellGroup => s.roles.includes('dev') ? 'dev' : 'insiders';

/** Adds up a group's sells into one event figure (shares of supply summed; of-position against what each held first). */
export function aggregate(coin: string, group: SellGroup, sells: readonly InsiderSell[]): Omit<SellEvent, 'level'> {
  const first = new Map<string, InsiderSell>(), latest = new Map<string, InsiderSell>();
  let sold = 0n, soldShare = 0, native = 0;
  for (const s of sells) {
    if (!first.has(s.wallet)) first.set(s.wallet, s);
    latest.set(s.wallet, s);
    sold += s.sold; soldShare += s.soldShare; native += s.native;
  }
  const held = [...first.values()].reduce((n, s) => n + s.before, 0n);
  const roles: Partial<Record<InsiderRole, number>> = {};
  for (const s of first.values()) { const r = mainRole(s.roles); roles[r] = (roles[r] ?? 0) + 1; }
  return { coin, group, sells: [...sells], wallets: [...first.keys()], soldShare, native, roles,
    ofPosition: held > sold ? Number((sold * 10_000n) / held) / 10_000 : 1,
    heldShare: [...latest.values()].reduce((n, s) => n + s.heldShare, 0),
    firstTs: sells[0]?.ts ?? 0, lastTs: sells.at(-1)?.ts ?? 0, firstTx: sells[0]?.tx.toLowerCase() ?? '' };
}

/** The level an aggregate earns, or null while it is still a crumb. */
export function levelOf(e: Pick<SellEvent, 'group' | 'soldShare' | 'ofPosition'>): SellLevel | null {
  if (e.soldShare < RULES.minSupplyShare || e.ofPosition < RULES.minPositionShare) return null;
  return e.soldShare >= RULES.dangerSupplyShare || (e.group === 'dev' && e.ofPosition >= RULES.devDangerPosition) ? 'danger' : 'monitor';
}

/** The pending sells of each coin and group, waiting to add up to an event. Bounded by the window. */
export class SellWindow {
  private readonly pending = new Map<string, InsiderSell[]>();

  /** Add a coin's new insider sells (oldest first); returns the events they complete, in order. */
  add(coin: string, sells: readonly InsiderSell[]): SellEvent[] {
    const out: SellEvent[] = [];
    for (const s of sells) {
      const group = groupOf(s), key = `${coin}:${group}`;
      const rows = (this.pending.get(key) ?? []).filter(p => p.ts > s.ts - RULES.windowSec && !(p.tx === s.tx && p.wallet === s.wallet));
      rows.push(s);
      const agg = aggregate(coin, group, rows), level = levelOf(agg);
      if (level) { out.push({ ...agg, level }); this.pending.delete(key); } else this.pending.set(key, rows);
    }
    return out;
  }

  /** Forget sells older than the window. */
  prune(nowSec: number) {
    for (const [k, rows] of this.pending) {
      const kept = rows.filter(r => r.ts > nowSec - RULES.windowSec);
      if (kept.length) this.pending.set(k, kept); else this.pending.delete(k);
    }
  }
  get size() { return this.pending.size; }
}

/** "42%", "6.1%", "6%" (whole numbers from 10% up). */
export const pct = (share: number) => {
  const v = share * 100;
  return `${v >= 10 ? Math.round(v) : Number(v.toFixed(1))}%`;
};
/** "1.8", "0.41", "150": two significant digits under 100. */
export const amount = (n: number) => String(n >= 100 ? Math.round(n) : Number(n.toPrecision(2)));
const minutes = (e: Pick<SellEvent, 'firstTs' | 'lastTs' | 'sells'>) => {
  if (new Set(e.sells.map(s => s.tx)).size < 2 || e.lastTs <= e.firstTs) return '';
  const m = Math.max(1, Math.ceil((e.lastTs - e.firstTs) / 60));
  return ` in ${m} ${m === 1 ? 'minute' : 'minutes'}`;
};
const ROLE_WORDS: Record<Exclude<InsiderRole, 'dev'>, [string, string]> = {
  sniper: ['sniper wallet', 'sniper wallets'], bundle: ['bundled wallet', 'bundled wallets'], linked: ['wallet tied to the dev', 'wallets tied to the dev'],
};

/** Why the account got it, last in the body. */
export type Reason = 'watched' | 'bag';

/** The alert's title and body, in plain words. `symbol` is the coin's symbol as safe text ('' when unknown). */
export function alertText(e: SellEvent, symbol: string, native: string, reason: Reason): { title: string; body: string } {
  const coin = symbol ? `$${symbol}` : 'coins', size = e.native > 0 ? ` (${amount(e.native)} ${native})` : '';
  const why = reason === 'watched' ? 'You watch this coin.' : 'Your wallet holds this coin.';
  const all = e.ofPosition >= 0.995;
  if (e.group === 'dev') {
    const held = e.heldShare > 0 ? `They still hold ${pct(e.heldShare)} of supply.` : 'They hold none of it now.';
    return { title: `Dev sold ${all ? 'all' : pct(e.ofPosition)} of their ${coin}${minutes(e)}${size}`,
      body: `That is ${pct(e.soldShare)} of supply. ${held} ${why} Check the coin before you trade.` };
  }
  const n = e.wallets.length, kinds = Object.keys(e.roles) as Exclude<InsiderRole, 'dev'>[];
  const word = kinds.length === 1 ? ROLE_WORDS[kinds[0]!][n === 1 ? 0 : 1] : n === 1 ? 'insider wallet' : 'insider wallets';
  const who = n === 1 ? (/^[aeiou]/.test(word) ? `An ${word}` : `A ${word}`) : `${n} ${word}`;
  const mix = kinds.length > 1 ? ` They are ${kinds.map(k => `${e.roles[k]} ${ROLE_WORDS[k][e.roles[k] === 1 ? 0 : 1]}`).join(', ')}.` : '';
  const what = `${n === 1 ? 'It' : 'They'} sold ${all ? 'everything' : `${pct(e.ofPosition)} of what`} ${n === 1 ? 'it' : 'they'} held${e.native > 0 ? `, for ${amount(e.native)} ${native}` : ''}.`;
  return { title: `${who} sold ${pct(e.soldShare)} of supply${minutes(e)}`, body: `${what}${mix} ${why} Check the coin before you trade.` };
}
