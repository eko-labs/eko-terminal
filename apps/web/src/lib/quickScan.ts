import { useEffect, useRef, useState } from 'react';
import { CoinSummarySchema, type CoinSummary } from '@eko/shared';
import { z } from 'zod';
import { fetchParsed } from './api';

export const CA_REGEX = /^0x[0-9a-fA-F]{40}$/;
export const SearchResponseSchema = z.object({ rows: z.array(CoinSummarySchema) });

/**
 * Extracts a standalone EVM contract address from pasted text. Deliberately strict so pasting normal URLs,
 * sentences or messages never hijacks the clipboard.
 */
export function extractPastedAddress(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  return CA_REGEX.test(trimmed) ? trimmed : null;
}

/** True when an event originated inside an interactive text-entry control or open modal dialog. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return true;
  return !!target.closest('[contenteditable="true"], [contenteditable=""], input, textarea, select');
}

export interface TypeaheadState {
  q: string;
  rows: CoinSummary[];
  loading: boolean;
}

/**
 * Debounced live search for ticker/name queries (>= 2 chars, non-address). Never fires during SSR or while
 * an explicit address resolution is running, and aborts superseded requests so stale responses never flash.
 */
export function useTypeaheadSearch(
  query: string,
  { enabled = true, delayMs = 180, limit = 8 }: { enabled?: boolean; delayMs?: number; limit?: number } = {},
): TypeaheadState | null {
  const [state, setState] = useState<TypeaheadState | null>(null);
  const reqId = useRef(0);

  useEffect(() => {
    const q = query.trim();
    if (!enabled || q.length < 2 || CA_REGEX.test(q) || typeof window === 'undefined') {
      setState(null);
      return;
    }
    const id = ++reqId.current;
    const ac = new AbortController();
    setState(prev => (prev && prev.q === q ? prev : { q, rows: prev?.rows ?? [], loading: true }));
    const timer = window.setTimeout(() => {
      void fetchParsed(`/search?q=${encodeURIComponent(q)}`, SearchResponseSchema, { signal: ac.signal })
        .then(({ rows }) => {
          if (ac.signal.aborted || reqId.current !== id) return;
          setState({ q, rows: rows.slice(0, limit), loading: false });
        })
        .catch(() => {
          if (ac.signal.aborted || reqId.current !== id) return;
          setState(prev => (prev && prev.q === q ? { ...prev, loading: false } : null));
        });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [query, enabled, delayMs, limit]);

  return state;
}
