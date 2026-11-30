import type { FeatureDemo } from '../../features';
import { createRadarCard, createRadarRows } from '../../mocks/demo/radar';
import { hashedAddress } from '../../mocks/demo/addresses';
import { pick } from '../../lib/chain';
import { LinkedDevsSchema, type LinkedCoin, type LinkedDev, type LinkedDevs, type Outcome, type Tie } from './model';

/**
 * Data for mock mode (VITE_MOCKS=1 VITE_FLAGS=linked_devs), shown in update films once the feature is live, so nothing
 * visible may read as made up. A small funding graph over the mock radar's deployers (their coin pages exist in mock
 * mode) and a few other deployers, each with older coins that ended in measured ways, answered by the same link rules
 * as the edge (apps/edge/src/features/linked_devs/linked.ts): same funder, funded this dev, funded by this dev; a hub
 * links no one. Loaded only in mock mode (features.ts `demo`).
 *
 * - $FROG's deployer leads: 4 linked devs, 12 coins, 7 rugged or dumped, and a honeypot.
 * - $GHOST and $MOSS share a funder; $TORCH's deployer is not traced yet but paid $COMET's.
 * - Every other radar deployer is funded by a bridge hub, not traced yet, or has no traced funder, in turn.
 */
const HOUR = 3600, DAY = 86_400;
const [PAD_A, PAD_B, PAD_C] = pick({ robinhood: ['pons', 'pangea', 'longxyz'], elysium: ['montra', 'pons', 'hyperforge'] } as const);

interface OldCoin { symbol: string; name: string; agoSec: number; outcome: Outcome | null; launchpad: string }
interface Wallet { coins: LinkedCoin[]; funder?: string | null }
const old = (symbol: string, name: string, agoSec: number, outcome: Outcome | null, launchpad: string = PAD_A): OldCoin => ({ symbol, name, agoSec, outcome, launchpad });

const BRIDGE = hashedAddress('linked:bridge'), FUNDER_B = hashedAddress('linked:funder:b');
const ASH = hashedAddress('linked:dev:ash'), QUARTZ = hashedAddress('linked:dev:quartz');

/** Who first paid whom (undefined: not traced yet; null: traced, nobody), and each deployer's older coins. */
const RINGS: { dev: string; funder: string | null | undefined; old: OldCoin[] }[] = [
  { dev: 'FROG', funder: 'RUNE', old: [] },
  { dev: 'RUNE', funder: BRIDGE, old: [old('SPARKLE', 'Sparkle', 9 * DAY + 5 * HOUR, 'rugged'), old('GLINT', 'Glint', 6 * DAY + 2 * HOUR, 'dumped', PAD_B), old('EMBERLY', 'Emberly', 3 * DAY + 7 * HOUR, 'rugged')] },
  { dev: 'DRIP', funder: 'RUNE', old: [old('PUDDLE', 'Puddle', 5 * DAY + 11 * HOUR, 'dumped'), old('MISTRAL', 'Mistral', 8 * DAY + 3 * HOUR, 'survived', PAD_C)] },
  { dev: ASH, funder: 'RUNE', old: [old('PUMICE', 'Pumice', 19 * HOUR, 'dumped', PAD_B), old('CRATER', 'Crater', 4 * DAY + 9 * HOUR, 'honeypot'), old('BASALT', 'Basalt', 7 * DAY + HOUR, 'rugged')] },
  { dev: 'REEF', funder: 'FROG', old: [old('LAGOON', 'Lagoon', 2 * DAY + 6 * HOUR, 'dumped')] },
  { dev: 'GHOST', funder: FUNDER_B, old: [old('WRAITH', 'Wraith', 11 * DAY + 4 * HOUR, 'survived', PAD_C)] },
  { dev: 'MOSS', funder: FUNDER_B, old: [old('GALE', 'Gale', 3 * DAY + 2 * HOUR, 'rugged'), old('ZEPHYR', 'Zephyr', 6 * DAY + 8 * HOUR, 'dumped', PAD_B)] },
  { dev: QUARTZ, funder: FUNDER_B, old: [old('GEODE', 'Geode', 2 * DAY + 10 * HOUR, 'rugged'), old('PRISM', 'Prism', 5 * DAY + 3 * HOUR, 'survived')] },
  { dev: 'HALO', funder: 'GHOST', old: [old('AUREOLE', 'Aureole', 4 * DAY + 5 * HOUR, 'dumped', PAD_C)] },
  { dev: 'TORCH', funder: undefined, old: [old('FLINT', 'Flint', 6 * DAY + 4 * HOUR, 'rugged')] },
  { dev: 'COMET', funder: 'TORCH', old: [old('SOOT', 'Soot', 22 * HOUR, 'dumped', PAD_B), old('KINDLE', 'Kindle', 3 * DAY + 9 * HOUR, 'rugged')] },
];
const FIRST: Record<Outcome, ['clear' | 'monitor' | 'danger', 'clear' | 'monitor' | 'danger']> = {
  rugged: ['monitor', 'danger'], honeypot: ['danger', 'danger'], dumped: ['clear', 'danger'], survived: ['clear', 'clear'] };

const u = (text: string) => ({ text, truncated: false, flags: [] as [] });
const iso = (sec: number) => new Date(sec * 1000).toISOString();

/** The demo's wallets and coins at `nowSec`. */
function build(nowSec: number) {
  const rows = createRadarRows().filter(r => createRadarCard(r.address));
  const devOf = new Map<string, string>(rows.map(r => [r.symbol.text, createRadarCard(r.address)!.identity.deployer.toLowerCase()]));
  const wallet = (name: string) => devOf.get(name) ?? name.toLowerCase();
  const wallets = new Map<string, Wallet>(), coinDev = new Map<string, string>();
  const at = (w: string) => { let x = wallets.get(w); if (!x) wallets.set(w, x = { coins: [] }); return x; };

  // Every radar deployer holds its live coin, with the radar's verdict and no outcome yet.
  for (const r of rows) {
    const d = devOf.get(r.symbol.text)!;
    at(d).coins.push({ token: r.address.toLowerCase() as LinkedCoin['token'], name: r.name, symbol: r.symbol, launchpad: r.launchpad,
      launchedAt: iso(nowSec - r.ageSec), firstVerdict: r.verdict, verdict: r.verdict, outcome: null, outcomeHorizon: null });
    coinDev.set(r.address.toLowerCase(), d);
  }
  for (const ring of RINGS) {
    const d = wallet(ring.dev), w = at(d);
    w.funder = ring.funder === undefined ? undefined : ring.funder === null ? null : wallet(ring.funder);
    for (const c of ring.old) {
      const token = hashedAddress(`linked:coin:${c.symbol}`).toLowerCase() as LinkedCoin['token'], [first, now] = c.outcome ? FIRST[c.outcome] : ['clear', 'clear'] as const;
      w.coins.push({ token, name: u(c.name), symbol: u(c.symbol), launchpad: c.launchpad, launchedAt: iso(nowSec - c.agoSec), firstVerdict: first, verdict: now,
        outcome: c.outcome, outcomeHorizon: c.outcome ? (c.agoSec < DAY ? '1h' : '24h') : null });
      coinDev.set(token, d);
    }
  }
  // The rest of the radar's deployers, in turn: paid by the bridge hub, not traced yet, or no traced funder.
  [...devOf.values()].filter(d => wallets.get(d)!.funder === undefined && !RINGS.some(r => wallet(r.dev) === d))
    .forEach((d, i) => { wallets.get(d)!.funder = i % 3 === 0 ? BRIDGE : i % 3 === 1 ? undefined : null; });
  for (const w of wallets.values()) w.coins.sort((a, b) => Date.parse(b.launchedAt) - Date.parse(a.launchedAt));
  return { wallets, coinDev };
}

/** The answer for a dev, by the edge's rules, from the demo graph. */
export function demoLinked(dev: string, nowSec = Math.floor(Date.now() / 1000), coin: string | null = null): LinkedDevs {
  const { wallets } = build(nowSec), me = dev.toLowerCase(), self = wallets.get(me);
  const fundees = (f: string) => [...wallets].filter(([, w]) => w.funder === f).map(([a]) => a);
  const isHub = (a: string) => a === BRIDGE || fundees(a).length >= 25;
  const funder = self?.funder ?? null, funderHub = funder ? isHub(funder) : false;
  const ties = new Map<string, Set<Tie>>();
  const tie = (d: string, t: Tie) => { if (d === me || !wallets.get(d)?.coins.length) return; let s = ties.get(d); if (!s) ties.set(d, s = new Set()); s.add(t); };
  if (funder && !funderHub) { tie(funder, 'funded_this_dev'); for (const d of fundees(funder)) tie(d, 'same_funder'); }
  const devIsHub = isHub(me);
  if (!devIsHub) for (const d of fundees(me)) tie(d, 'funded_by_this_dev');

  const order: Tie[] = ['funded_this_dev', 'same_funder', 'funded_by_this_dev'];
  const linked: LinkedDev[] = [...ties].map(([d, t]) => {
    const coins = wallets.get(d)!.coins, outcomes = { rugged: 0, honeypot: 0, dumped: 0, survived: 0, none: 0 };
    for (const c of coins) outcomes[c.outcome ?? 'none']++;
    return { address: d as LinkedDev['address'], ties: order.filter(x => t.has(x)), launches: coins.length, outcomes, coins, truncated: false };
  });
  const bad = (l: LinkedDev) => l.outcomes.rugged + l.outcomes.honeypot + l.outcomes.dumped;
  linked.sort((a, b) => bad(b) - bad(a) || b.launches - a.launches || a.address.localeCompare(b.address));
  const summary = { devs: linked.length, coins: 0, rugged: 0, honeypot: 0, dumped: 0, survived: 0, none: 0 };
  for (const l of linked) { summary.coins += l.launches; for (const k of ['rugged', 'honeypot', 'dumped', 'survived', 'none'] as const) summary[k] += l.outcomes[k]; }
  const traced = self && self.funder !== undefined;
  return LinkedDevsSchema.parse({ dev: me, coin, available: true,
    funding: { status: !traced ? 'pending' : !funder ? 'none' : funderHub ? 'hub' : 'traced', funder, fundedAt: funder ? iso(nowSec - 12 * DAY - (parseInt(me.slice(2, 6), 16) % 40) * HOUR) : null,
      queued: !traced && !!self?.coins.length },
    devIsHub, devLaunches: self?.coins.length ?? 0, linked, truncated: false, summary,
    coverage: { since: iso(nowSec - 48 * DAY), checkedAt: iso(nowSec) } });
}

/** The answer for a coin: its deployer's, or none when the coin is unknown. */
export function demoLinkedForCoin(coin: string, nowSec = Math.floor(Date.now() / 1000)): LinkedDevs {
  const c = coin.toLowerCase(), dev = build(nowSec).coinDev.get(c);
  if (dev) return demoLinked(dev, nowSec, c);
  return LinkedDevsSchema.parse({ dev: null, coin: c, available: true, funding: { status: 'pending', funder: null, fundedAt: null, queued: false }, devIsHub: false, devLaunches: 0,
    linked: [], truncated: false, summary: { devs: 0, coins: 0, rugged: 0, honeypot: 0, dumped: 0, survived: 0, none: 0 },
    coverage: { since: iso(nowSec - 48 * DAY), checkedAt: iso(nowSec) } });
}

const demo: FeatureDemo = {
  fetch({ method, route }) {
    if (method !== 'GET') return undefined;
    const dev = /^\/v2\/linked-devs\/(0x[0-9a-fA-F]{40})$/.exec(route);
    if (dev) return { body: demoLinked(dev[1]!) };
    const coin = /^\/v2\/coins\/(0x[0-9a-fA-F]{40})\/linked-devs$/.exec(route);
    if (coin) return { body: demoLinkedForCoin(coin[1]!) };
    return undefined;
  },
};
export default demo;
