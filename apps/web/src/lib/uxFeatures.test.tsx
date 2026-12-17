import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RadarRow } from '@eko/shared';
import { extractPastedAddress } from './quickScan';
import { MAX_RECENT_COINS, parseRecentCoins, useRecentCoins } from './recentCoins';
import { maybePlayDangerChime, resetAlertSoundCooldowns, useAlertSound } from './alertSound';
import { useHideDanger } from '../store/hideDanger';
import { filterRows, rowWhy } from '../pages/terminal/radarModel';
import { simpleRowWhy } from '../features/simple_mode/model';
import { savedDismissed, useSimple } from '../features/simple_mode/choice';
import { ViewBannerView } from '../features/simple_mode/ViewBanner';
import Switch from '../features/simple_mode/Switch';
import { createRadarRows } from '../mocks/demo/radar';

let mockPath = '/radar';
vi.mock('./router', () => ({ usePath: () => mockPath, navigate: vi.fn() }));
const { RecentCoinsBarView } = await import('../components/RecentCoinsBar');
const { AlertSoundButtonView } = await import('../components/AlertSoundButton');

const addr = (hex: string) => `0x${hex.repeat(40).slice(0, 40)}` as `0x${string}`;

afterEach(() => {
  useRecentCoins.getState().clear();
  useHideDanger.getState().setHideDanger(false);
  useAlertSound.setState({ enabled: false });
  useSimple.setState({ choice: 'simple', switched: false, dismissedBanners: [], nudged: false, coinsViewed: [] });
  resetAlertSoundCooldowns();
  mockPath = '/radar';
  vi.restoreAllMocks();
});

describe('paste-to-scan helper', () => {
  it('accepts standalone 42-char EVM addresses and rejects prose or URLs', () => {
    const valid = addr('ab');
    expect(extractPastedAddress(valid)).toBe(valid);
    expect(extractPastedAddress(`  ${valid}\n`)).toBe(valid);
    expect(extractPastedAddress(`https://ekoterminal.com/coin/${valid}`)).toBeNull();
    expect(extractPastedAddress('0x1234')).toBeNull();
    expect(extractPastedAddress('PEPE')).toBeNull();
    expect(extractPastedAddress('')).toBeNull();
  });
});

describe('recent coins store and bar', () => {
  it('deduplicates case-insensitively, caps at 6, and updates verdicts live', () => {
    for (let i = 1; i <= 8; i++) {
      useRecentCoins.getState().record({
        address: addr(i.toString(16)),
        symbol: `C${i}`,
        name: `Coin ${i}`,
        verdict: 'clear',
        at: i * 1000,
      });
    }
    expect(useRecentCoins.getState().items).toHaveLength(MAX_RECENT_COINS);
    expect(useRecentCoins.getState().items[0]!.symbol).toBe('C8');
    expect(useRecentCoins.getState().items.at(-1)!.symbol).toBe('C3');

    // Re-visiting an older coin moves it to the front without duplicating.
    useRecentCoins.getState().record({
      address: addr('4').toUpperCase().replace('0X', '0x'),
      symbol: 'C4',
      verdict: 'pending',
      at: 99_000,
    });
    expect(useRecentCoins.getState().items).toHaveLength(MAX_RECENT_COINS);
    expect(useRecentCoins.getState().items[0]!.symbol).toBe('C4');
    // Keeps resolved verdict instead of regressing to pending.
    expect(useRecentCoins.getState().items[0]!.verdict).toBe('clear');

    useRecentCoins.getState().updateVerdict(addr('4'), 'danger');
    expect(useRecentCoins.getState().items[0]!.verdict).toBe('danger');
  });

  it('ignores malformed storage entries safely', () => {
    expect(parseRecentCoins('not-json')).toEqual([]);
    expect(parseRecentCoins(JSON.stringify([{ address: 'bad', symbol: 'X' }, { address: addr('a'), symbol: 'OK', verdict: 'clear', at: 1 }]))).toHaveLength(1);
  });

  it('renders nothing when empty or off terminal routes, and highlights the active coin', () => {
    expect(renderToStaticMarkup(<RecentCoinsBarView items={[]} path="/radar" onClear={() => {}} />)).toBe('');
    const a = addr('1'), b = addr('2');
    useRecentCoins.getState().record({ address: a, symbol: 'ALPHA', verdict: 'clear', at: 1 });
    useRecentCoins.getState().record({ address: b, symbol: 'BETA', verdict: 'danger', at: 2 });
    const items = useRecentCoins.getState().items;

    const html = renderToStaticMarkup(<RecentCoinsBarView items={items} path={`/coin/${b}`} onClear={() => {}} />);
    expect(html).toContain('Recently viewed coins');
    expect(html).toContain('$BETA');
    expect(html).toContain('$ALPHA');
    expect(html).toContain('recent-dot v-danger');
    expect(html).toContain('aria-current="page"');

    expect(renderToStaticMarkup(<RecentCoinsBarView items={items} path="/settings" onClear={() => {}} />)).toBe('');
  });
});

describe('Hide Danger filter & inline verdict reasons', () => {
  it('hides Danger rows everywhere except when explicitly viewing the Danger tab', () => {
    const rows = createRadarRows();
    const hasDanger = rows.some((r) => r.verdict === 'danger');
    expect(hasDanger).toBe(true);

    const hidden = filterRows(rows, 'All', 'All', false, 'degen', { hideDanger: true });
    expect(hidden.every((r) => r.verdict !== 'danger')).toBe(true);

    const explicitDanger = filterRows(rows, 'Danger', 'All', false, 'degen', { hideDanger: true });
    expect(explicitDanger.length).toBeGreaterThan(0);
    expect(explicitDanger.every((r) => r.verdict === 'danger')).toBe(true);
  });

  it('surfaces a single crisp plain-English reason for Radar and Simple rows', () => {
    const base = createRadarRows()[0]!;
    const mk = (patch: Partial<RadarRow>): RadarRow => ({ ...base, ...patch });
    const refusedSell = { status: 'refused' as const, asOfBlock: 100, checkedAt: '2026-12-16T00:00:00.000Z' };

    expect(rowWhy(mk({ verdict: 'clear', verdictPending: false, topPlaybook: undefined }))).toBeNull();
    expect(rowWhy(mk({ verdict: 'danger', verdictPending: false, sellCheck: refusedSell, topPlaybook: 'dev_dump' }))).toBe('Sell fails');
    expect(rowWhy(mk({ verdict: 'monitor', verdictPending: false, sellCheck: undefined, topPlaybook: 'malicious_hook' }))).toBe('Unreviewed hook');
    expect(rowWhy(mk({ verdict: 'danger', verdictPending: false, sellCheck: undefined, topPlaybook: 'malicious_hook' }))).toBe('Malicious hook');
    expect(rowWhy(mk({ verdict: 'monitor', verdictPending: false, sellCheck: undefined, topPlaybook: undefined, exitCost1kPct: 60, unavailable: [] }))).toBe('High exit cost');

    expect(simpleRowWhy(mk({ verdict: 'clear', verdictPending: false }))).toBeNull();
    expect(simpleRowWhy(mk({ verdict: 'danger', verdictPending: false, sellCheck: refusedSell }))).toBe('You may not be able to sell it.');
    expect(simpleRowWhy(mk({ verdict: 'monitor', verdictPending: false, sellCheck: undefined, topPlaybook: 'malicious_hook' }))).toMatch(/hasn't checked yet/);
  });
});

describe('opt-in Danger alert sound', () => {
  it('stays muted by default and respects per-coin cooldown when enabled', () => {
    expect(useAlertSound.getState().enabled).toBe(false);
    expect(maybePlayDangerChime(addr('a'), 30_000, 1000)).toBe(false);
    const offHtml = renderToStaticMarkup(<AlertSoundButtonView enabled={false} onToggle={() => {}} />);
    expect(offHtml).toContain('Sound: Off');
    expect(offHtml).toContain('aria-pressed="false"');

    // Mock AudioContext to verify chime triggers once inside the cooldown window.
    const start = vi.fn(), stop = vi.fn();
    class FakeAudioContext {
      currentTime = 0;
      state = 'running';
      destination = {};
      createOscillator() {
        return { type: '', frequency: { setValueAtTime: vi.fn() }, connect: vi.fn(), start, stop };
      }
      createGain() {
        return { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
      }
    }
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    useAlertSound.setState({ enabled: true });

    expect(maybePlayDangerChime(addr('a'), 30_000, 10_000)).toBe(true);
    expect(start).toHaveBeenCalledTimes(2); // 2-tone chime
    // Inside cooldown: suppressed
    expect(maybePlayDangerChime(addr('a'), 30_000, 20_000)).toBe(false);
    // After cooldown: chimes again
    expect(maybePlayDangerChime(addr('a'), 30_000, 45_000)).toBe(true);
    expect(start).toHaveBeenCalledTimes(4);

    const onHtml = renderToStaticMarkup(<AlertSoundButtonView enabled onToggle={() => {}} />);
    expect(onHtml).toContain('Sound: On');
    expect(onHtml).toContain('aria-pressed="true"');
    vi.unstubAllGlobals();
  });
});

describe('Simple / Full view discoverability & reminders', () => {
  it('labels the desktop top-bar switch with View and renders both dismissible mode banners', () => {
    const sw = renderToStaticMarkup(<Switch compact={false} />);
    expect(sw).toContain('sv-switch-kicker');
    expect(sw).toContain('>View<');
    expect(sw).toContain('sv-switch-fresh');

    const simpleBanner = renderToStaticMarkup(<ViewBannerView view="simple" onSwitch={() => {}} onDismiss={() => {}} />);
    expect(simpleBanner).toContain('Simple view');
    expect(simpleBanner).toContain('Switch to Full →');
    expect(simpleBanner).toContain('Dismiss view reminder');

    const fullBanner = renderToStaticMarkup(<ViewBannerView view="full" onSwitch={() => {}} onDismiss={() => {}} />);
    expect(fullBanner).toContain('Full terminal');
    expect(fullBanner).toContain('Switch to Simple →');
  });

  it('triggers the one-time view nudge on the 2nd distinct coin only when the user has never switched', () => {
    expect(useSimple.getState().noteCoinVisit(addr('1'))).toBe(false);
    // Revisiting the same coin does not count as a 2nd coin.
    expect(useSimple.getState().noteCoinVisit(addr('1'))).toBe(false);
    // 2nd distinct coin fires the one-time nudge.
    expect(useSimple.getState().noteCoinVisit(addr('2'))).toBe(true);
    // 3rd coin never fires again.
    expect(useSimple.getState().noteCoinVisit(addr('3'))).toBe(false);

    // If the visitor already manually switched views, nudge never fires.
    useSimple.setState({ switched: false, nudged: false, coinsViewed: [] });
    useSimple.getState().choose('full');
    expect(useSimple.getState().switched).toBe(true);
    expect(useSimple.getState().noteCoinVisit(addr('4'))).toBe(false);
    expect(useSimple.getState().noteCoinVisit(addr('5'))).toBe(false);
  });

  it('tracks per-view banner dismissals safely', () => {
    expect(savedDismissed('["simple","bogus"]')).toEqual(['simple']);
    expect(savedDismissed('bad-json')).toEqual([]);
    useSimple.getState().dismissBanner('simple');
    expect(useSimple.getState().dismissedBanners).toEqual(['simple']);
    useSimple.getState().dismissBanner('full');
    expect(useSimple.getState().dismissedBanners).toEqual(['simple', 'full']);
  });
});
