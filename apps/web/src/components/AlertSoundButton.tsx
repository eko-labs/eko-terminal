import { useAlertSound } from '../lib/alertSound';

function SpeakerIcon({ on }: { on: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 6.2h2.8L8.8 3.2v9.6L5.3 9.8H2.5z" />
      {on
        ? <><path d="M11.2 5.6a3.4 3.4 0 0 1 0 4.8" /><path d="M13 3.9a5.8 5.8 0 0 1 0 8.2" /></>
        : <path d="M11 6l3.5 4M14.5 6L11 10" />}
    </svg>
  );
}

export function AlertSoundButtonView({ enabled, compact = false, onToggle }: { enabled: boolean; compact?: boolean; onToggle: () => void }) {
  const title = enabled
    ? 'Danger alert sound is on (plays when a watched or open coin flips to Danger). Click to mute.'
    : 'Danger alert sound is muted. Click to turn on live Danger chimes.';

  return (
    <button
      type="button"
      className={`btn sound-btn${compact ? ' sound-btn-compact' : ''}${enabled ? ' on' : ''}`}
      aria-pressed={enabled}
      aria-label={enabled ? 'Mute Danger alert sound' : 'Enable Danger alert sound'}
      title={title}
      onClick={onToggle}
    >
      <SpeakerIcon on={enabled} />
      {!compact && <span>Sound: {enabled ? 'On' : 'Off'}</span>}
    </button>
  );
}

/**
 * Quiet opt-in toggle for Danger flip audio chimes (muted by default).
 * In compact mode (sidebar footer), renders a small square speaker button beside Alerts.
 */
export function AlertSoundButton({ compact = false }: { compact?: boolean }) {
  const enabled = useAlertSound((s) => s.enabled);
  const toggle = useAlertSound((s) => s.toggle);
  return <AlertSoundButtonView enabled={enabled} compact={compact} onToggle={toggle} />;
}
