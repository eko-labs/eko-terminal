import { useSimple, type ViewChoice } from './choice';
import { FullIntro } from './Walkthrough';
import './simple.css';

const OPTIONS: { value: ViewChoice; label: string; tip: string }[] = [
  { value: 'simple', label: 'Simple', tip: 'Plain-English verdicts for fast checks' },
  { value: 'full', label: 'Full', tip: 'Full trench terminal: Radar, New Pairs, Dev Sells & raw checks' },
];

/** Simple | Full, in the top bar on every page. Switching is instant: the page re-renders in the other view. */
export default function Switch({ compact }: { compact: boolean }) {
  const choice = useSimple(s => s.choice), choose = useSimple(s => s.choose), switched = useSimple(s => s.switched);
  return <div className={`sv-switch${compact ? ' compact' : ''}${!switched ? ' sv-switch-fresh' : ''}`} role="radiogroup" aria-label="How much EKO shows" data-walk="switch"
    onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); const next = choice === 'simple' ? 'full' : 'simple'; choose(next); (e.currentTarget.querySelector(`[data-value="${next}"]`) as HTMLElement | null)?.focus(); } }}>
    {!compact && <span className="sv-switch-kicker" aria-hidden="true">View</span>}
    {OPTIONS.map(o => <button key={o.value} type="button" role="radio" data-value={o.value} title={o.tip} aria-checked={choice === o.value} tabIndex={choice === o.value ? 0 : -1}
      onClick={(e) => { e.stopPropagation(); choose(o.value); }}>{o.label}</button>)}
    <FullIntro phone={compact} />
  </div>;
}
