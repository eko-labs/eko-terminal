import { useEffect, useState } from 'react';
import { api, ApiError, fetchParsed } from '../../lib/api';
import { navigate } from '../../lib/router';
import { useApp } from '../../store/app';
import { useWatch } from '../../store/watch';
import { addLocal, loadLocal, saveLocal, shortAddress, TrackedListSchema, TrackedWalletSchema } from './model';

/**
 * Compact 1-click inline Track Wallet button rendered beside wallet addresses via CoinSlots.wallet.
 * Signed-out visitors store up to MAX_ANONYMOUS wallets in browser storage; signed-in accounts sync via
 * /v1/tracked-wallets. One shared module store keeps every row for the same wallet in sync without
 * per-row network fetches.
 */
const listeners = new Set<() => void>();
let localSet = new Set<string>();
let localReady = false;
let remoteOwner: string | null = null;
let remoteSet = new Set<string>();
let remoteFlight: Promise<void> | null = null;

function emit() {
  for (const fn of listeners) fn();
}

function readLocalSet(): Set<string> {
  if (!localReady) {
    localSet = new Set(loadLocal().map(w => w.wallet.toLowerCase()));
    localReady = true;
  }
  return localSet;
}

function syncLocalFromStorage() {
  localSet = new Set(loadLocal().map(w => w.wallet.toLowerCase()));
  localReady = true;
  emit();
}

function ensureRemote(owner: string) {
  if (remoteOwner === owner) return;
  remoteOwner = owner;
  remoteSet = new Set();
  emit();
  const captured = owner;
  remoteFlight = fetchParsed('/tracked-wallets', TrackedListSchema, { background: true })
    .then(res => {
      if (remoteOwner !== captured) return;
      remoteSet = new Set(res.items.map(i => i.wallet.toLowerCase()));
      emit();
    })
    .catch(() => undefined)
    .finally(() => {
      if (remoteOwner === captured) remoteFlight = null;
    });
}

function clearRemote() {
  if (remoteOwner === null) return;
  remoteOwner = null;
  remoteSet = new Set();
  remoteFlight = null;
  emit();
}

function isTracked(wallet: string, signedIn: boolean): boolean {
  const key = wallet.toLowerCase();
  return signedIn ? remoteSet.has(key) : readLocalSet().has(key);
}

export function WalletTrackButton({ wallet }: { coin: string; wallet: string }) {
  const owner = useWatch(s => s.owner);
  const signedIn = !!owner;
  const key = wallet.toLowerCase();
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const bump = () => setTick(n => n + 1);
    listeners.add(bump);
    if (owner) ensureRemote(owner);
    else {
      clearRemote();
      syncLocalFromStorage();
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === 'eko.trackedWallets.v1') syncLocalFromStorage();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(bump);
      window.removeEventListener('storage', onStorage);
    };
  }, [owner]);

  const tracked = isTracked(key, signedIn);

  const toggle = async () => {
    if (busy) return;
    const toast = useApp.getState().toast;
    if (!signedIn) {
      const current = loadLocal();
      if (current.some(w => w.wallet === key)) {
        const next = current.filter(w => w.wallet !== key);
        saveLocal(next);
        syncLocalFromStorage();
        toast({ kind: 'info', title: `Stopped tracking ${shortAddress(wallet)}` });
        return;
      }
      const next = addLocal(current, key, '');
      if ('error' in next) {
        toast({ kind: 'warn', title: next.error });
        return;
      }
      saveLocal(next);
      syncLocalFromStorage();
      toast({
        kind: 'ok',
        title: `Tracking ${shortAddress(wallet)}`,
        body: 'Saved in this browser. Open Tracked wallets to see its trades.',
        action: { label: 'Open', run: () => navigate('/wallets') },
      });
      return;
    }

    setBusy(true);
    try {
      if (remoteFlight) await remoteFlight;
      if (remoteSet.has(key)) {
        await api(`/tracked-wallets/${key}`, { method: 'DELETE' });
        remoteSet = new Set([...remoteSet].filter(w => w !== key));
        emit();
        toast({ kind: 'info', title: `Stopped tracking ${shortAddress(wallet)}` });
      } else {
        await fetchParsed('/tracked-wallets', TrackedWalletSchema, {
          method: 'POST',
          body: { wallet: key, nickname: '', alerts: false },
        });
        remoteSet = new Set([...remoteSet, key]);
        emit();
        toast({
          kind: 'ok',
          title: `Tracking ${shortAddress(wallet)}`,
          body: 'Its trades appear in Tracked wallets.',
          action: { label: 'Open', run: () => navigate('/wallets') },
        });
      }
    } catch (e) {
      toast({
        kind: 'error',
        title: e instanceof ApiError && e.message ? e.message : 'Could not update tracked wallet. Try again.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className={`wt-inline-btn${tracked ? ' on' : ''}`}
      disabled={busy}
      aria-pressed={tracked}
      aria-label={tracked ? `Stop tracking ${wallet}` : `Track wallet ${wallet}`}
      title={tracked ? 'Tracking in Tracked wallets (click to remove)' : 'Track this wallet'}
      onClick={e => {
        e.stopPropagation();
        void toggle();
      }}
    >
      {tracked ? 'Tracking' : '+ Track'}
    </button>
  );
}

export default WalletTrackButton;
