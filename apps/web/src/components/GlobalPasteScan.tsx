import { useEffect, useRef } from 'react';
import { extractPastedAddress, isEditableTarget } from '../lib/quickScan';
import { resolveAddress } from '../lib/resolveCoin';
import { navigate } from '../lib/router';
import { useApp } from '../store/app';

const shortCa = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Global paste-to-scan shortcut: pressing Cmd/Ctrl+V anywhere outside an input, textarea, or open dialog
 * with a standalone 0x contract address immediately resolves and opens that coin page.
 */
export function GlobalPasteScan() {
  const busy = useRef(false);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (busy.current) return;
      if (isEditableTarget(e.target)) return;
      if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) return;
      const addr = extractPastedAddress(e.clipboardData?.getData('text'));
      if (!addr) return;
      e.preventDefault();
      busy.current = true;
      useApp.getState().toast({ kind: 'info', title: `Scanning ${shortCa(addr)}`, body: 'Checking on-chain pool & verdict…' });
      void resolveAddress(addr)
        .catch(() => undefined)
        .finally(() => {
          busy.current = false;
          navigate(`/coin/${addr}`);
        });
    };

    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  return null;
}
