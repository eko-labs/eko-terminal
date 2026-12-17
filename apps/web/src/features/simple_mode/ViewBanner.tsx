import { useEffect } from 'react';
import { useApp } from '../../store/app';
import { useShell } from '../../store/shell';
import { useSimple, type ViewChoice } from './choice';
import './simple.css';

const COPY: Record<ViewChoice, { tag: string; body: string; cta: string; target: ViewChoice }> = {
  simple: {
    tag: 'Simple view',
    body: 'Prefer the full terminal with Radar tables, New Pairs, Dev Sells & raw checks?',
    cta: 'Switch to Full →',
    target: 'full',
  },
  full: {
    tag: 'Full terminal',
    body: 'Want calmer plain-English verdicts without the dense tables?',
    cta: 'Switch to Simple →',
    target: 'simple',
  },
};

export function ViewBannerView({
  view,
  onSwitch,
  onDismiss,
}: {
  view: ViewChoice;
  onSwitch: () => void;
  onDismiss: () => void;
}) {
  const c = COPY[view];
  return (
    <div className="sv-mode-banner" role="region" aria-label={`${c.tag} tip`}>
      <span className="sv-mode-tag">{c.tag}</span>
      <p className="sv-mode-text">{c.body}</p>
      <div className="sv-mode-actions">
        <button type="button" className="btn btn-sm sv-mode-cta" onClick={onSwitch}>
          {c.cta}
        </button>
        <button
          type="button"
          className="sv-mode-close"
          onClick={onDismiss}
          aria-label="Dismiss view reminder"
          title="Dismiss"
        >
          ×
        </button>
      </div>
    </div>
  );
}

/**
 * Clean, dismissible one-line reminder on Simple Coins and Full Radar so visitors immediately know both
 * Simple and Full views exist and can switch in one click. Respects dismissal per view and hides in Full
 * when the `simple_mode` feature flag is off.
 */
export function ViewBanner({ view }: { view: ViewChoice }) {
  const enabled = useShell((s) => !!s.config?.flags.simple_mode);
  const dismissed = useSimple((s) => s.dismissedBanners.includes(view));
  const choose = useSimple((s) => s.choose);
  const dismissBanner = useSimple((s) => s.dismissBanner);

  if (view === 'full' && !enabled) return null;
  if (dismissed) return null;

  return (
    <ViewBannerView
      view={view}
      onSwitch={() => {
        choose(COPY[view].target);
        window.scrollTo({ top: 0 });
      }}
      onDismiss={() => dismissBanner(view)}
    />
  );
}

/**
 * Gentle, one-time toast reminder triggered on the 2nd coin a visitor opens if they have never tried
 * switching between Simple and Full views yet.
 */
export function useViewNudge(address: string, view: ViewChoice) {
  const enabled = useShell((s) => !!s.config?.flags.simple_mode);
  useEffect(() => {
    if (view === 'full' && !enabled) return;
    if (!address) return;
    const shouldNudge = useSimple.getState().noteCoinVisit(address);
    if (!shouldNudge) return;
    const target: ViewChoice = view === 'simple' ? 'full' : 'simple';
    useApp.getState().toast({
      kind: 'info',
      title: view === 'simple' ? 'Tip: Full terminal mode' : 'Tip: Simple view available',
      body: view === 'simple'
        ? 'Switch to Full anytime from the top bar for Radar tables, New Pairs, Dev Sells & raw checks.'
        : 'Prefer plain-English verdicts? Switch to Simple anytime from the top bar.',
      action: {
        label: view === 'simple' ? 'Try Full' : 'Try Simple',
        run: () => {
          useSimple.getState().choose(target);
          window.scrollTo({ top: 0 });
        },
      },
    });
  }, [address, view, enabled]);
}
