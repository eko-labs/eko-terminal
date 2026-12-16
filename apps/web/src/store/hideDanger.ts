import { create } from 'zustand';

export const HIDE_DANGER_KEY = 'eko.hideDanger';

function storage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

function readInitial(): boolean {
  try { return storage()?.getItem(HIDE_DANGER_KEY) === '1'; } catch { return false; }
}

function writeValue(v: boolean) {
  try { storage()?.setItem(HIDE_DANGER_KEY, v ? '1' : '0'); } catch { /* ignore private storage */ }
}

interface HideDangerState {
  hideDanger: boolean;
  setHideDanger(v: boolean): void;
  toggle(): void;
}

/**
 * Shared local preference to hide Danger / Don't buy coins across Radar, New Pairs, and Simple Coins.
 * Defaults to false so first-time views match all existing server/client defaults.
 */
export const useHideDanger = create<HideDangerState>((set, get) => ({
  hideDanger: readInitial(),
  setHideDanger(v) {
    writeValue(v);
    set({ hideDanger: v });
  },
  toggle() {
    const next = !get().hideDanger;
    writeValue(next);
    set({ hideDanger: next });
  },
}));
