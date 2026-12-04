import { useState } from 'react';
import { copyOrDownloadProofCard, type ProofCardInput } from '../lib/proofCard';
import { useApp } from '../store/app';

export interface ProofCardButtonProps extends ProofCardInput {
  className?: string;
}

function IconCard() {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.2" />
      <path d="M2 6h12M4.5 9.5h3M9.5 9.5h2" />
    </svg>
  );
}

export function ProofCardButton({
  address,
  symbol,
  name,
  verdict,
  reason,
  block,
  exitCost1kPct,
  sellRefused,
  insidersDumpUsd100,
  liquidityUsd,
  top10Pct,
  score,
  smartBuyers,
  className,
}: ProofCardButtonProps) {
  const [busy, setBusy] = useState(false);

  const handleClick = () => {
    if (busy) return;
    setBusy(true);
    void copyOrDownloadProofCard({
      address,
      symbol,
      name,
      verdict,
      reason,
      block,
      exitCost1kPct,
      sellRefused,
      insidersDumpUsd100,
      liquidityUsd,
      top10Pct,
      score,
      smartBuyers,
    })
      .then((mode) => {
        useApp.getState().toast({
          kind: 'ok',
          title: mode === 'copied' ? 'Proof card copied' : 'Proof card downloaded',
        });
      })
      .catch(() => {
        useApp.getState().toast({
          kind: 'error',
          title: 'Could not generate proof card.',
        });
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <button
      type="button"
      className={className ? `btn ${className}` : 'btn'}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={handleClick}
    >
      <IconCard />
      {busy ? 'Rendering…' : 'Proof card'}
    </button>
  );
}
