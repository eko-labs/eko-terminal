import radarProfiles from '../../mocks/demo/radar-profiles.json';
import { DevProfileSchema, type DevLaunch, type DevProfile, type Ended } from './model';

/**
 * Demo data for mock mode (VITE_MOCKS=1 VITE_FLAGS=dev_profile): GET /v2/devs/:address, served by the mock transport
 * only while the flag is on (features.ts `mocks`). Example values only; every address is generated here.
 *
 * - The featured deployer is the one behind the radar demo's $FROG, so the coin page's deployer line and the radar
 *   inspector lead to a full profile: nine launches with a mix of endings, three crew wallets.
 * - Its crew wallets and every other radar demo deployer get a smaller profile of their own, built from their address.
 * - Any other address has no recorded launches.
 */
const HOUR = 3600, DAY = 86_400;
const frog = radarProfiles.find((c) => c.symbol === 'FROG')!;
export const DEMO_DEV = frog.deployer.address.toLowerCase() as `0x${string}`;

/** A stable, made-up address for a demo label (FNV-1a stretched to 20 bytes). */
export function demoAddress(label: string): `0x${string}` {
  let out = '', h = 0x811c9dc5;
  for (let round = 0; out.length < 40; round++) {
    for (const ch of `${label}#${round}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return `0x${out.slice(0, 40)}`;
}

const u = (text: string) => ({ text, truncated: false, flags: [] as [] });
type Flag = DevLaunch['flags'][number];
interface Seed { symbol: string; name: string; agoSec: number; launchpad: string; first: DevLaunch['firstVerdict']; strongest: DevLaunch['strongestVerdict'];
  flags?: Flag[]; ended: Ended; source?: DevLaunch['source']; token?: string }

function launch(s: Seed, nowSec: number): DevLaunch {
  const launched = nowSec - s.agoSec, measured = s.ended !== 'still_trading' && s.ended !== 'no_trades' && s.ended !== 'pending';
  return { token: (s.token ?? demoAddress(`coin:${s.symbol}`)) as `0x${string}`, name: u(s.name), symbol: u(s.symbol), launchpad: s.launchpad,
    launchedAt: new Date(launched * 1000).toISOString(), block: 9_400_000 + Math.floor(launched / 2) % 1_000_000,
    firstVerdict: s.first, strongestVerdict: s.strongest, flags: s.flags ?? [], ended: s.ended,
    endedAt: measured ? new Date((launched + DAY) * 1000).toISOString() : null, source: s.source ?? 'live' };
}

/** The featured deployer's launches, newest first. */
const FEATURED: Seed[] = [
  { symbol: 'FROG', name: frog.name, agoSec: frog.ageMin * 60, launchpad: frog.launchpad === 'Pons' ? 'pons' : 'pangea', token: frog.address.toLowerCase(),
    first: 'monitor', strongest: 'danger', flags: [{ id: 'migration_dump', level: 'danger' }, { id: 'wash_to_trend', level: 'monitor' }], ended: 'still_trading' },
  { symbol: 'TIDEPOOL', name: 'Tidepool', agoSec: 14 * HOUR, launchpad: 'pons', first: 'clear', strongest: 'monitor', flags: [{ id: 'holder_concentration', level: 'monitor' }], ended: 'still_trading' },
  { symbol: 'RIPTIDE', name: 'Riptide', agoSec: 19 * HOUR, launchpad: 'pons', first: 'monitor', strongest: 'monitor', flags: [{ id: 'bundle_dump', level: 'monitor' }], ended: 'pending' },
  { symbol: 'SALTMARSH', name: 'Saltmarsh', agoSec: DAY + 6 * HOUR, launchpad: 'pons', first: 'clear', strongest: 'danger', flags: [{ id: 'dev_dump', level: 'danger' }], ended: 'dev_dumped' },
  { symbol: 'KELP', name: 'Kelp Forest', agoSec: 2 * DAY + 3 * HOUR, launchpad: 'pangea', first: 'danger', strongest: 'danger', flags: [{ id: 'bundle_dump', level: 'danger' }, { id: 'dev_dump', level: 'danger' }], ended: 'dev_dumped' },
  { symbol: 'BRINE', name: 'Brine', agoSec: 3 * DAY + 9 * HOUR, launchpad: 'pons', first: 'clear', strongest: 'monitor', flags: [{ id: 'holder_concentration', level: 'monitor' }], ended: 'collapsed' },
  { symbol: 'DRIFTWOOD', name: 'Driftwood', agoSec: 4 * DAY + HOUR, launchpad: 'pons', first: 'clear', strongest: 'clear', ended: 'survived' },
  { symbol: 'URCHIN', name: 'Urchin', agoSec: 5 * DAY + 5 * HOUR, launchpad: 'pangea', first: 'danger', strongest: 'danger', flags: [{ id: 'honeypot', level: 'danger' }], ended: 'unsellable' },
  { symbol: 'SHOAL', name: 'Shoal', agoSec: 6 * DAY + 2 * HOUR, launchpad: 'pons', first: null, strongest: null, ended: 'no_trades', source: 'replay' },
];
const FUNDER = demoAddress('funder'), FUNDER_UP = demoAddress('funder-hub');
const CREW = [
  { address: demoAddress('crew:same-1'), launches: 5, relation: 'same_funder' as const },
  { address: demoAddress('crew:same-2'), launches: 2, relation: 'same_funder' as const },
  { address: demoAddress('crew:paid-1'), launches: 1, relation: 'funded_by_this' as const },
];

/** A smaller generated record for a demo wallet with `n` launches, `danger` of which reached Danger. */
const POOL = ['PEBBLE', 'GULL', 'CORAL', 'SPRAT', 'TIDE', 'MUSSEL', 'HERON', 'WHELK', 'SKATE', 'PLANKTON', 'BARNACLE', 'SEAGLASS'];
const ROTATION: Ended[] = ['dev_dumped', 'survived', 'collapsed', 'dev_dumped', 'no_trades', 'unsellable', 'survived'];
function generated(address: string, n: number, danger: number): Seed[] {
  const offset = parseInt(address.slice(2, 6), 16) % POOL.length;
  return Array.from({ length: n }, (_, i) => {
    const symbol = `${POOL[(offset + i) % POOL.length]}${i >= POOL.length ? i : ''}`, ended = i === 0 ? 'pending' : ROTATION[(offset + i) % ROTATION.length]!;
    const hot = i < danger;
    return { symbol, name: symbol[0] + symbol.slice(1).toLowerCase(), agoSec: i === 0 ? 7 * HOUR : i * DAY + ((offset * 37 + i * 911) % 20) * HOUR,
      launchpad: (offset + i) % 3 ? 'pons' : 'pangea', first: ended === 'no_trades' ? null : hot && i % 2 ? 'monitor' : 'clear',
      strongest: ended === 'no_trades' ? null : hot ? 'danger' : ended === 'collapsed' ? 'monitor' : 'clear',
      flags: hot ? [{ id: ended === 'unsellable' ? 'honeypot' : 'dev_dump', level: 'danger' }] : [], ended, source: ended === 'no_trades' ? 'replay' : 'live' };
  });
}

function profile(address: string, seeds: Seed[], nowSec: number, funding: DevProfile['funding'], crew: DevProfile['crew']): DevProfile {
  const launches = seeds.map((s) => launch(s, nowSec));
  const ended = { unsellable: 0, collapsed: 0, dev_dumped: 0, survived: 0, no_trades: 0, pending: 0 };
  for (const l of launches) if (l.ended !== 'still_trading') ended[l.ended]++;
  return DevProfileSchema.parse({ address: address as `0x${string}`, available: true,
    summary: { launches: launches.length, danger: launches.filter((l) => l.strongestVerdict === 'danger').length, stillTrading: launches.filter((l) => l.ended === 'still_trading').length, ended },
    launches, truncated: false, funding, crew, coverage: { since: new Date((nowSec - 48 * DAY) * 1000).toISOString(), horizon: '24h' } });
}

/** The demo profile for any address. */
export function demoDevProfile(address: string, nowSec = Math.floor(Date.now() / 1000)): DevProfile {
  const a = address.toLowerCase();
  if (a === DEMO_DEV) return profile(address, FEATURED, nowSec, { status: 'traced', funders: [
    { address: FUNDER, launches: 0, fundedAt: new Date((nowSec - 9 * DAY) * 1000).toISOString(), tx: null, hub: false },
    { address: FUNDER_UP, launches: 0, fundedAt: new Date((nowSec - 30 * DAY) * 1000).toISOString(), tx: null, hub: true }] }, CREW);
  const mate = CREW.find((c) => c.address === a);
  if (mate) return profile(address, generated(a, mate.launches, Math.ceil(mate.launches / 2)), nowSec,
    mate.relation === 'same_funder'
      ? { status: 'traced', funders: [{ address: FUNDER, launches: 0, fundedAt: new Date((nowSec - 8 * DAY) * 1000).toISOString(), tx: null, hub: false }] }
      : { status: 'traced', funders: [{ address: DEMO_DEV, launches: FEATURED.length, fundedAt: new Date((nowSec - 7 * DAY) * 1000).toISOString(), tx: null, hub: false }] },
    mate.relation === 'same_funder' ? [{ address: DEMO_DEV, launches: FEATURED.length, relation: 'same_funder' }, ...CREW.filter((c) => c.relation === 'same_funder' && c.address !== a)] : []);
  const radar = radarProfiles.find((c) => c.deployer.address.toLowerCase() === a);
  if (radar) return profile(address, generated(a, Math.min(radar.deployer.launches, 12), Math.min(radar.deployer.flagged, radar.deployer.launches, 12)), nowSec, { status: 'none', funders: [] }, []);
  return profile(address, [], nowSec, { status: 'pending', funders: [] }, []);
}

/** The mock transport's handler: an answer for GET /v2/devs/:address, undefined for anything else. */
export default function devProfileMocks(route: string, method: string): unknown {
  const m = /^\/v2\/devs\/(0x[0-9a-fA-F]{40})$/.exec(route);
  return method === 'GET' && m ? demoDevProfile(m[1]!) : undefined;
}
