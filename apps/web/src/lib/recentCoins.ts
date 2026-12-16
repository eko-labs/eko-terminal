import { create } from 'zustand';
import type { RadarRow } from '@eko/shared';
import { CA_REGEX } from './quickScan';

export type VerdictLevel = RadarRow['verdict'];

export const RECENT_COINS_KEY = 'eko.recentCoins.v1';
export const MAX_RECENT_COINS = 6;

export interface RecentCoin {
  address: string;
  symbol: string;
  name?: string;
  verdict: VerdictLevel;
  at: number;
}

const VALID_VERDICTS = new Set<VerdictLevel>(['clear', 'monitor', 'danger', 'pending']);

function storage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

export function parseRecentCoins(raw: string | null): RecentCoin[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: RecentCoin[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.address !== 'string' || !CA_REGEX.test(r.address)) continue;
      const key = r.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const symbol = typeof r.symbol === 'string' ? r.symbol.trim().slice(0, 24) : '';
      const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 48) : undefined;
      const verdict: VerdictLevel = typeof r.verdict === 'string' && VALID_VERDICTS.has(r.verdict as VerdictLevel)
        ? (r.verdict as VerdictLevel) : 'pending';
      const at = typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : 0;
      out.push({ address: r.address, symbol, ...(name ? { name } : {}), verdict, at });
      if (out.length >= MAX_RECENT_COINS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function save(items: RecentCoin[]) {
  try { storage()?.setItem(RECENT_COINS_KEY, JSON.stringify(items)); } catch { /* ignore private/full storage */ }
}

interface RecentCoinsState {
  items: RecentCoin[];
  record(coin: Omit<RecentCoin, 'at'> & { at?: number }): void;
  updateVerdict(address: string, verdict: VerdictLevel): void;
  remove(address: string): void;
  clear(): void;
}

export const useRecentCoins = create<RecentCoinsState>((set) => ({
  items: parseRecentCoins(storage()?.getItem(RECENT_COINS_KEY) ?? null),
  record(coin) {
    if (!CA_REGEX.test(coin.address)) return;
    const key = coin.address.toLowerCase();
    set((state) => {
      const existing = state.items.find((c) => c.address.toLowerCase() === key);
      const cleanSymbol = coin.symbol.trim().slice(0, 24);
      const cleanName = coin.name?.trim().slice(0, 48);
      const merged: RecentCoin = {
        address: coin.address,
        symbol: cleanSymbol || existing?.symbol || '',
        ...(cleanName || existing?.name ? { name: cleanName || existing?.name } : {}),
        verdict: coin.verdict !== 'pending' ? coin.verdict : (existing?.verdict ?? 'pending'),
        at: coin.at ?? Date.now(),
      };
      // Avoid noisy writes if this coin is already at the head with identical displayed fields.
      const head = state.items[0];
      if (head && head.address.toLowerCase() === key && head.symbol === merged.symbol && head.verdict === merged.verdict) {
        return state;
      }
      const next = [merged, ...state.items.filter((c) => c.address.toLowerCase() !== key)].slice(0, MAX_RECENT_COINS);
      save(next);
      return { items: next };
    });
  },
  updateVerdict(address, verdict) {
    const key = address.toLowerCase();
    set((state) => {
      const idx = state.items.findIndex((c) => c.address.toLowerCase() === key);
      if (idx < 0 || state.items[idx]!.verdict === verdict) return state;
      const next = state.items.map((c, i) => (i === idx ? { ...c, verdict } : c));
      save(next);
      return { items: next };
    });
  },
  remove(address) {
    const key = address.toLowerCase();
    set((state) => {
      const next = state.items.filter((c) => c.address.toLowerCase() !== key);
      if (next.length === state.items.length) return state;
      save(next);
      return { items: next };
    });
  },
  clear() {
    save([]);
    set({ items: [] });
  },
}));
