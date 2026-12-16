import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import type { CoinSummary, Untrusted } from '@eko/shared';
import { IconAlert, IconCheck, IconEye, IconInfo, IconOct, IconSearch } from '../../components/icons';
import { LedMatrix, Shimmer, UntrustedText } from '../../components/ui';
import { fetchParsed } from '../../lib/api';
import { navigate } from '../../lib/router';
import { checkingLabel, resolveAddress } from '../../lib/resolveCoin';
import { CA_REGEX, extractPastedAddress, SearchResponseSchema, useTypeaheadSearch } from '../../lib/quickScan';
import { answerOf, type Answer, type AnswerKind, type Reason, type Tone } from './model';
import { Decode } from '../../pages/terminal/radarMotion';

/** A coin's ticker; a coin that has no name yet (seconds after launch) shows its short address, never a lone "$". */
export function Ticker({ symbol, address }: { symbol: Untrusted; address: string }) {
  if (!symbol.text.trim()) return <span className="sv-noname" title={address}>{`${address.slice(0, 6)}…${address.slice(-4)}`}</span>;
  return <Decode text={`$${symbol.text}`}><span>$<UntrustedText value={symbol} /></span></Decode>;
}

const ICONS: Record<AnswerKind, ComponentType<{ size?: number }>> = { ok: IconCheck, careful: IconAlert, dont: IconOct, checking: IconEye };
/** The site's verdict chip classes (styles/ui.css .verdict), so the answer wears the same plate as Full's. */
const CHIP: Record<AnswerKind, string> = { ok: 'clear', careful: 'monitor', dont: 'danger', checking: 'pending' };

/** The answer as the site's verdict chip, in plain words: `lg` on the coin page, as Full's glance band draws it. */
export function AnswerChip({ answer, size, walk }: { answer: Answer; size?: 'lg' | 'md'; walk?: string }) {
  const Icon = ICONS[answer.kind];
  // Still checking: the blue LED ring and a shimmering word, as Full's pending chip has (components/ui VerdictChip).
  if (answer.kind === 'checking') return <span className={`verdict ${CHIP.checking} scanning sv-chip${size ? ` sv-chip-${size}` : ''}`} data-walk={walk} aria-busy="true">
    <LedMatrix pattern="ring" size={size === 'lg' ? 28 : size === 'md' ? 16 : 14} /><Shimmer>{answer.word}</Shimmer></span>;
  return <span className={`verdict ${CHIP[answer.kind]} sv-chip${size ? ` sv-chip-${size}` : ''}`} data-walk={walk}><Icon />{answer.word}</span>;
}

const REASON_ICONS: Record<Tone, ComponentType<{ size?: number }>> = { good: IconCheck, watch: IconAlert, bad: IconOct, neutral: IconInfo };
/** Up to three plain reasons, each with its small icon, the strongest first. */
export function Reasons({ reasons }: { reasons: Reason[] }) {
  return <ul className="sv-reasons">{reasons.map(r => { const Icon = REASON_ICONS[r.tone]; return <li key={r.text} className={`sv-reason sv-reason-${r.tone}`}><Icon size={16} /><span>{r.text}</span></li>; })}</ul>;
}

const shortCa = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/**
 * The big search box, with the header search's rules (components/shell/Shell.tsx ScanBox): a pasted address opens that
 * coin right away; typing a name or ticker shows matching coins live (copycats share names, so EKO never guesses),
 * and arrow keys + Enter pick a match.
 */
export function CoinSearch() {
  const [query, setQuery] = useState(''), [busy, setBusy] = useState(false);
  const [found, setFound] = useState<{ q: string; rows: CoinSummary[] } | null>(null), [failed, setFailed] = useState(false), [checking, setChecking] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false), [activeIdx, setActiveIdx] = useState(-1);
  const form = useRef<HTMLFormElement>(null);
  const live = useTypeaheadSearch(query, { enabled: !busy && !checking && !found && !dismissed });
  const visibleRows = found ? found.rows : (live && live.rows.length > 0 ? live.rows : null);
  const open = useCallback((address: string) => { setQuery(''); setFound(null); setDismissed(false); setActiveIdx(-1); navigate(`/coin/${address}`); }, []);
  const scanAddress = useCallback(async (addr: string) => {
    setBusy(true); setFailed(false); setFound(null); setDismissed(true); setChecking(addr);
    try { await resolveAddress(addr); } finally { setBusy(false); setChecking(null); open(addr); }
  }, [open]);
  useEffect(() => { setActiveIdx(-1); }, [query, found]);
  useEffect(() => {
    if (!found && !visibleRows) return;
    const away = (e: PointerEvent) => { if (!form.current?.contains(e.target as Node)) { setFound(null); setDismissed(true); } };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setFound(null); setDismissed(true); } };
    window.addEventListener('pointerdown', away); window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('pointerdown', away); window.removeEventListener('keydown', esc); };
  }, [found, visibleRows]);
  const dropdown = found ?? (live && !live.loading && live.rows.length > 0 ? { q: live.q, rows: live.rows } : null);
  return <form ref={form} className="sv-search" role="search" onSubmit={async (e) => {
    e.preventDefault(); const q = query.trim(); if (!q || busy) return;
    if (visibleRows && activeIdx >= 0 && visibleRows[activeIdx]) { open(visibleRows[activeIdx]!.address); return; }
    if (CA_REGEX.test(q)) { await scanAddress(q); return; }
    setBusy(true); setFailed(false); setDismissed(true);
    try {
      const { rows } = await fetchParsed(`/search?q=${encodeURIComponent(q)}`, SearchResponseSchema);
      if (rows.length === 1) open(rows[0]!.address); else setFound({ q, rows });
    } catch { setFailed(true); } finally { setBusy(false); }
  }}>
    <label className="sv-search-box">
      {checking ? <LedMatrix pattern="sweep" size={22} /> : <IconSearch size={22} />}
      <span className="sr-only">Paste a coin address to check it</span>
      {/* While a pasted address is checked, the box says so in the input's place: nothing around it moves. */}
      {checking ? <span className="sv-search-checking" role="status"><Shimmer>{checkingLabel(checking)}</Shimmer></span> : <input value={query}
        onChange={e => { setQuery(e.target.value); setFound(null); setFailed(false); setDismissed(false); }}
        onFocus={() => { if (query.trim().length >= 2) setDismissed(false); }}
        onPaste={e => {
          const addr = extractPastedAddress(e.clipboardData?.getData('text'));
          if (!addr || busy) return;
          e.preventDefault();
          setQuery(addr);
          void scanAddress(addr);
        }}
        onKeyDown={e => {
          if (!visibleRows?.length) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIdx(i => (i + 1) % visibleRows.length); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIdx(i => (i <= 0 ? visibleRows.length - 1 : i - 1)); }
        }}
        placeholder="Paste a coin address or search a ticker" autoComplete="off" spellCheck={false} enterKeyHint="go" />}
      <button type="submit" className="sv-btn sv-btn-small" disabled={busy || !query.trim()}>{busy && !checking ? 'Checking…' : 'Check'}</button>
    </label>
    {failed && <p className="sv-search-note" role="status">EKO couldn't search just now. Try again in a moment.</p>}
    {dropdown && <div className="sv-search-found" role="status">{dropdown.rows.length
      ? <><p className="sv-search-note">{found ? `${dropdown.rows.length} coins are called “${dropdown.q}”. Copycats use the same names, so pick carefully.` : `Matching coins for “${dropdown.q}” — check the address before opening.`}</p>
        <ul>{dropdown.rows.map((r, i) => <li key={r.address}><button type="button" className={i === activeIdx ? 'active' : undefined} onMouseEnter={() => setActiveIdx(i)} onClick={() => open(r.address)}>
          <span className="sv-found-id"><b>$<UntrustedText value={r.symbol} /></b><span><UntrustedText value={r.name} /> · <span className="sv-found-ca num">{shortCa(r.address)}</span></span></span>
          <AnswerChip answer={answerOf({ level: r.verdict, pending: r.verdictPending, historyPartial: r.historyPartial, guard: r.guardV2 })} />
        </button></li>)}</ul></>
      : <p className="sv-search-note">EKO doesn't know a coin called “{dropdown.q}” yet. Paste its address instead.</p>}</div>}
  </form>;
}
