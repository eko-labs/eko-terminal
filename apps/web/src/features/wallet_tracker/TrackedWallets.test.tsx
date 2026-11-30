import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { useWatch } from '../../store/watch';
import { enabledRoutes, resolveRoute, withFeatures, BASE_ROUTES } from '../../routes';
import { featuresFrom } from '../../features';
import feature from './index';
import TrackedWallets, { AddWallet, TradeFeed, WalletList } from './TrackedWallets';
import { addLocal, asUntrusted, cleanNickname, FeedSchema, loadLocal, localItem, MAX_ANONYMOUS, parseWallet, saveLocal, type FeedRow } from './model';

// Server rendering uses Zustand's original snapshot; select the seeded client state for these fixtures (as Watch.test does).
vi.mock('../../store/watch', async importOriginal => {
  const actual = await importOriginal<typeof import('../../store/watch')>();
  return { ...actual, useWatch: Object.assign((select: (state: ReturnType<typeof actual.useWatch.getState>) => unknown) => select(actual.useWatch.getState()), actual.useWatch) };
});
afterEach(() => useWatch.getState().setOwner(null));

const W1 = `0x${'1'.repeat(40)}`, W2 = `0x${'2'.repeat(40)}`, COIN = `0x${'a'.repeat(40)}`;
const NOW = 1_800_000_000, noop = () => {};
const row = (over: Partial<FeedRow> = {}): FeedRow => FeedSchema.parse({ rows: [{ wallet: W1, coin: COIN, symbol: { text: 'MEME', flags: [], truncated: false }, side: 'buy', usd: 3, ts: NOW - 120,
  tx: `0x${'f'.repeat(64)}`, verdict: 'danger', ...over }] }).rows[0]!;
const FORBIDDEN = /smart money|guarantee|win rate|rug-proof|\bsafe\b|audited|will (pump|moon|go up)/i;

function memoryStore() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, data };
}

describe('wallet tracker model', () => {
  it('checks addresses and cleans nicknames as untrusted text', () => {
    expect(parseWallet(`  ${W1.toUpperCase().replace('0X', '0x')} `)).toEqual({ wallet: W1 });
    expect(parseWallet('0x123')).toHaveProperty('error');
    expect(cleanNickname('  a\u0000b‮   c ')).toBe('a b c');
    expect(cleanNickname('x'.repeat(50))).toHaveLength(32);
  });
  it('keeps at most three wallets in the browser for signed-out visitors, and survives bad storage', () => {
    let list = addLocal([], W1, 'One') as ReturnType<typeof loadLocal>;
    list = addLocal(list, W2, 'Two') as typeof list;
    list = addLocal(list, `0x${'3'.repeat(40)}`, '') as typeof list;
    expect(list).toHaveLength(MAX_ANONYMOUS);
    expect(addLocal(list, `0x${'4'.repeat(40)}`, 'Four')).toHaveProperty('error');
    // Renaming one already kept is fine at the limit.
    expect((addLocal(list, W1, 'Renamed') as typeof list).find(w => w.wallet === W1)?.nickname).toBe('Renamed');
    const store = memoryStore();
    saveLocal(list, store);
    expect(loadLocal(store)).toEqual(list);
    store.setItem('eko.trackedWallets.v1', '{not json');
    expect(loadLocal(store)).toEqual([]);
    store.setItem('eko.trackedWallets.v1', JSON.stringify([...list, ...list].map(w => ({ ...w, nickname: 'a\u0007b' }))));
    expect(loadLocal(store)).toHaveLength(MAX_ANONYMOUS);
    expect(loadLocal(store)[0]!.nickname).toBe('a b');
    expect(loadLocal(null)).toEqual([]);
  });
});

describe('tracked wallets page', () => {
  it('lists trades with coin, side, USD size, time, the verdict chip and a link to check the coin', () => {
    const html = render(<TradeFeed rows={[row({ native: 0.000412 }), row({ side: 'sell', usd: null, verdict: 'pending', tx: `0x${'e'.repeat(64)}`, symbol: { text: '', flags: [], truncated: false } })]}
      names={new Map([[W1, asUntrusted('Whale')]])} nowSec={NOW} />);
    expect(html).toContain('Bought'); expect(html).toContain('Sold');
    expect(html).toContain('$3.00'); expect(html).toContain('size unknown');
    // The native amount in this build's coin (HYPE in the default Elysium build, ETH with VITE_EKO_CHAIN=robinhood).
    expect(html).toMatch(/0\.000412 (HYPE|ETH)/);
    expect(html).toContain('MEME'); expect(html).toContain('Whale'); expect(html).toContain('2m ago');
    expect(html).toContain('verdict danger');
    expect(html.match(/Check before you ape/g)).toHaveLength(2);
    expect(html).toContain(`href="/coin/${COIN}"`);
    // A coin with no symbol yet falls back to its short address.
    expect(html).toContain('0xaaaa…aaaa');
    expect(render(<TradeFeed rows={[]} names={new Map()} nowSec={NOW} />)).toContain('No trades from these wallets');
  });
  it('shows nicknames and coin symbols inert, never as markup', () => {
    const evil = { text: '<img src=x onerror=alert(1)>', flags: ['agent_bait' as const], truncated: false };
    const html = render(<TradeFeed rows={[row({ symbol: evil, nickname: evil })]} names={new Map()} nowSec={NOW} />);
    expect(html).not.toMatch(/<img/); expect(html).toContain('untrusted-value'); expect(html).toContain('Agent bait');
    const list = render(<WalletList items={[{ wallet: W1 as `0x${string}`, nickname: asUntrusted('<script>x</script>'), alerts: false }]} signedIn={false} pending={[]} onAlerts={noop} onRemove={noop} />);
    expect(list).not.toMatch(/<script/);
  });
  it('offers the buy alert only to signed-in accounts', () => {
    const items = [{ wallet: W1 as `0x${string}`, nickname: asUntrusted('Whale'), alerts: true }, localItem({ wallet: W2, nickname: '' })];
    const signed = render(<WalletList items={items} signedIn pending={[]} onAlerts={noop} onRemove={noop} />);
    expect(signed.match(/Alert on buys/g)).toHaveLength(2); expect(signed).toContain('checked');
    expect(signed).toContain('0x2222…2222');
    const guest = render(<WalletList items={items} signedIn={false} pending={[]} onAlerts={noop} onRemove={noop} />);
    expect(guest).not.toContain('Alert on buys'); expect(guest.match(/>Remove</g)).toHaveLength(2);
    expect(render(<AddWallet signedIn count={0} limit={50} busy={false} onAdd={async () => null} />)).toContain('Alert me when it buys');
    const full = render(<AddWallet signedIn={false} count={3} limit={3} busy={false} onAdd={async () => null} />);
    expect(full).not.toContain('Alert me when it buys'); expect(full).toContain('3 of 3 wallets'); expect(full).toMatch(/<button[^>]*disabled[^>]*>Track wallet/);
  });
  it('tells signed-out visitors their wallets stay in this browser, and keeps the copy within the claims rules', () => {
    const guest = render(<TrackedWallets />);
    expect(guest).toContain('Tracked wallets'); expect(guest).toContain('kept in this browser only'); expect(guest).toContain('Connect wallet');
    expect(guest).not.toMatch(FORBIDDEN);
    useWatch.getState().setOwner('demo-account');
    const signed = render(<TrackedWallets />);
    expect(signed).not.toContain('kept in this browser only'); expect(signed).toContain('0 of 50 wallets'); expect(signed).toContain('Open alerts');
    expect(signed).not.toMatch(FORBIDDEN);
  });
  it('adds its page only while the wallet_tracker flag is on', () => {
    expect(feature.routes?.map(r => r.path)).toEqual(['/wallets']);
    const routes = withFeatures(BASE_ROUTES, featuresFrom({ './features/wallet_tracker/index.ts': { default: feature } }));
    expect(routes.find(r => r.path === '/wallets')?.flag).toBe('wallet_tracker');
    expect(enabledRoutes({}).some(r => r.path === '/wallets')).toBe(false);
    expect(enabledRoutes({ wallet_tracker: true }).some(r => r.path === '/wallets')).toBe(true);
    expect(resolveRoute('/wallets')).toBeNull();
  });
});
