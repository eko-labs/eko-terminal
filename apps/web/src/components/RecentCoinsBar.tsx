import { Link } from '../lib/Link';
import { usePath } from '../lib/router';
import { useRecentCoins, type RecentCoin } from '../lib/recentCoins';

const shortCa = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const TERMINAL_PREFIXES = ['/radar', '/pairs', '/coin/', '/watch', '/feed'];

function onTerminalRoute(path: string): boolean {
  return TERMINAL_PREFIXES.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p));
}

export function RecentCoinsBarView({ items, path, onClear }: { items: readonly RecentCoin[]; path: string; onClear: () => void }) {
  if (!items.length || !onTerminalRoute(path)) return null;
  const activeAddr = path.startsWith('/coin/') ? path.slice('/coin/'.length).split('/')[0]?.toLowerCase() : null;

  return (
    <nav className="recent-bar" aria-label="Recently viewed coins">
      <span className="recent-label">Recent</span>
      <ul className="recent-list">
        {items.map((coin) => {
          const active = activeAddr === coin.address.toLowerCase();
          const label = coin.symbol ? `$${coin.symbol}` : shortCa(coin.address);
          return (
            <li key={coin.address}>
              <Link
                to={`/coin/${coin.address}`}
                className={`recent-pill${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined}
                title={`${label}${coin.name ? ` · ${coin.name}` : ''} (${shortCa(coin.address)})`}
              >
                <i className={`recent-dot v-${coin.verdict}`} aria-hidden="true" />
                <span>{label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
      <button type="button" className="recent-clear" onClick={onClear} aria-label="Clear recent coins" title="Clear recent coins">
        Clear
      </button>
    </nav>
  );
}

/**
 * Compact quick-switch strip for recently inspected coins (up to 6, stored locally).
 * Renders nothing until the visitor has opened at least one coin, keeping first-time screens clean.
 */
export function RecentCoinsBar() {
  const path = usePath();
  const items = useRecentCoins((s) => s.items);
  const clear = useRecentCoins((s) => s.clear);
  return <RecentCoinsBarView items={items} path={path} onClear={clear} />;
}
