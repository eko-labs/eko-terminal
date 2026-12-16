import { useEffect, useRef } from 'react';
import type { WatchBody } from '@eko/shared';
import { useWatch, watchKey } from '../store/watch';
import { useShell } from '../store/shell';
import { useApp } from '../store/app';
import { maybePlayDangerChime } from '../lib/alertSound';
import { navigate } from '../lib/router';
export function ConnectWatch() { return <div className="connect-card"><p>Connect and verify your wallet to manage watches and notifications.</p><button className="btn" onClick={() => window.dispatchEvent(new Event('eko:open-wallet'))}>Connect wallet</button></div>; }
/** Shared by coin, Radar and the bags screen when its packet lands. */
export function WatchButton({ kind = 'coin', target }: WatchBody) {
  const owner = useWatch(s => s.owner), watched = useWatch(s => s.items.some(w => watchKey(w) === watchKey({ kind, target }))), busy = useWatch(s => s.pending.includes(watchKey({ kind, target }))), crews = useShell(s => !!s.config?.flags.rug_ring_radar);
  if (kind === 'crew' && !crews) return null;
  return <button className="btn" aria-pressed={watched} disabled={busy} onClick={() => {
    if (!owner) { window.dispatchEvent(new Event('eko:open-wallet')); return; }
    void useWatch.getState().change({ kind, target }, watched, crews).catch(() => useApp.getState().toast({ kind: 'error', title: 'Could not update watch. Try again.' }));
  }}>{busy ? 'Saving watch…' : watched ? 'Watching' : 'Watch'}</button>;
}
export function WatchRuntime({ owner }: { owner: string | null }) {
  const rt = useShell(s => s.realtime);
  const seenVerdict = useRef(new Map<string, string>());
  useEffect(() => {
    useWatch.getState().setOwner(owner);
    seenVerdict.current.clear();
    if (!owner) return;
    void useWatch.getState().refresh().catch(() => {});
    void useWatch.getState().resyncAlerts().catch(() => {});
    return () => useWatch.getState().setOwner(null);
  }, [owner]);
  useEffect(() => {
    if (!rt || !owner) return;
    return rt.subscribeBatch('alerts', events => useWatch.getState().receive(events), async () => {
      const [, seq] = await Promise.all([useWatch.getState().refresh(), useWatch.getState().resyncAlerts()]); return seq;
    });
  }, [rt, owner]);
  useEffect(() => {
    if (!rt || !owner) return;
    return rt.subscribeBatch('radar', (events) => {
      const watched = new Set(useWatch.getState().items.filter(w => w.kind === 'coin').map(w => w.target.toLowerCase()));
      if (!watched.size) return;
      for (const e of events) {
        if (e.kind !== 'row_upsert') continue;
        const addr = e.data.address.toLowerCase();
        if (!watched.has(addr)) continue;
        const next = e.data.verdict;
        const prev = seenVerdict.current.get(addr);
        seenVerdict.current.set(addr, next);
        if (prev && prev !== 'danger' && next === 'danger') {
          maybePlayDangerChime(addr);
          const sym = e.data.symbol.text.trim();
          const label = sym ? `$${sym}` : `${e.data.address.slice(0, 6)}…${e.data.address.slice(-4)}`;
          useApp.getState().toast({
            kind: 'warn',
            title: `${label} flipped to Danger`,
            body: 'A watched coin changed verdict on live scan.',
            action: { label: 'Open coin', run: () => navigate(`/coin/${e.data.address}`) },
          });
        }
      }
    });
  }, [rt, owner]);
  return null;
}
