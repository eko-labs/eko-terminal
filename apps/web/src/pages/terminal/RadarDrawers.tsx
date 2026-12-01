import { lazy, Suspense, type ComponentProps } from 'react';

const Inspector = lazy(() => import('./RadarParts').then(m => ({ default: m.CoinInspector })));
const Panel = lazy(() => import('../../components/trade/TradePanel').then(m => ({ default: m.TradePanel })));

export function CoinInspector(props: ComponentProps<typeof Inspector>) {
  return <Suspense fallback={<aside className="insp radar-insp" id="radar-inspector" aria-busy="true">
    <div className="insp-bar"><span>Coin</span><button className="iconbtn" aria-label="Close details" onClick={props.close}>×</button></div>
    <div className="skel" aria-label="Loading coin details" style={{ height: 100 }} />
  </aside>}><Inspector {...props} /></Suspense>;
}

export function TradePanel(props: ComponentProps<typeof Panel>) {
  return <Suspense fallback={<div className="skel" aria-label="Loading trade panel" style={{ height: 100 }} />}>
    <Panel {...props} />
  </Suspense>;
}
