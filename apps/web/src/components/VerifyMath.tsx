import { useState } from 'react';
import { explorerAddress, explorerBlock } from '../lib/coinLinks';
import { SELL_CHECK_SOURCE } from '../pages/trust/scoreboardModel';
import './verify-math.css';

export interface VerifyMathProps {
  address: string;
  block?: number;
  checkedAt?: string;
  poolId?: string;
  launchpad?: string;
  sellStatus?: 'sellable' | 'refused';
  exit1kPct?: number;
  quoteSymbol?: string;
}

export function VerifyMath({ address, block, checkedAt, poolId, launchpad, sellStatus, exit1kPct, quoteSymbol }: VerifyMathProps) {
  const blockUrl = block === undefined ? null : explorerBlock(block), tokenUrl = explorerAddress(address);
  const result = sellStatus === 'refused' ? 'Simulated sell failed / returned under 5%'
    : exit1kPct !== undefined && Number.isFinite(exit1kPct) ? `$1,000 simulated round trip: ${exit1kPct}% exit cost`
    : sellStatus === 'sellable' ? 'Simulated sell completed; $1,000 exit cost not recorded' : 'Sell check not recorded';
  const details = JSON.stringify({ block: block ?? null, checkedAt: checkedAt ?? null, token: address, poolId: poolId ?? null,
    launchpad: launchpad ?? null, quoteSymbol: quoteSymbol ?? null, result, simulationSource: SELL_CHECK_SOURCE }, null, 2);
  const [copy, setCopy] = useState<{ details: string; status: 'copied' | 'failed' } | null>(null);
  const status = copy?.details === details ? copy.status : null;
  const copyDetails = async () => {
    try {
      await navigator.clipboard.writeText(details);
      setCopy({ details, status: 'copied' });
    } catch {
      setCopy({ details, status: 'failed' });
    }
  };
  return <details className="verify-math">
    <summary>Verify the math</summary>
    <div className="verify-math-body">
      <dl>
        <dt>Pinned block</dt><dd>{blockUrl ? <a href={blockUrl} target="_blank" rel="noopener noreferrer">{block!.toLocaleString('en-US')}</a> : 'Not recorded'}</dd>
        <dt>Checked at</dt><dd>{checkedAt ? <time dateTime={checkedAt}>{checkedAt}</time> : 'Not recorded'}</dd>
        <dt>Token contract</dt><dd>{tokenUrl ? <a href={tokenUrl} target="_blank" rel="noopener noreferrer">{address}</a> : address}</dd>
        {poolId && <><dt>Pool ID</dt><dd>{poolId}</dd></>}
        {launchpad && <><dt>Launchpad</dt><dd>{launchpad}</dd></>}
        {quoteSymbol && <><dt>Quote asset</dt><dd>{quoteSymbol}</dd></>}
      </dl>
      <p>{result}</p>
      <p><a href={SELL_CHECK_SOURCE} target="_blank" rel="noopener noreferrer">Public sell-check source</a></p>
      <button type="button" className="btn btn-sm" onClick={copyDetails}>{status === 'copied' ? 'Copied' : 'Copy check details'}</button>
      <span role="status" className="verify-math-status">{status === 'copied' ? 'Check details copied.' : status === 'failed' ? 'Could not copy. Try again or select the details above.' : ''}</span>
    </div>
  </details>;
}
