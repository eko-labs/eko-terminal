import { useEffect, useMemo, useState } from 'react';
import type { Alert } from '@eko/shared';
import { UntrustedText } from '../../components/ui';
import { Link } from '../../lib/Link';
import { ApiError, fetchParsed } from '../../lib/api';
import { formatAge } from '../../lib/format';
import { useWatch } from '../../store/watch';
import { AccountViewSchema, DEFAULT_RULES, mergeAlerts, rulesText, SettingsSchema, type DevSellRules, type DevSellSettings } from './model';
import './dev-sells.css';

const message = (e: unknown, fallback: string) => e instanceof ApiError && e.message ? e.message : fallback;

/** Where alerts come from: the coins the account watches, and the coins its wallet holds. */
export function SourceToggles({ settings, busy, onChange }: { settings: DevSellSettings; busy: boolean; onChange: (next: DevSellSettings) => void }) {
  return <fieldset className="ds-sources" disabled={busy}><legend className="eyebrow">Alert me for</legend>
    <label className="ds-check"><input type="checkbox" checked={settings.watched} onChange={e => onChange({ ...settings, watched: e.target.checked })} />Coins I watch</label>
    <label className="ds-check"><input type="checkbox" checked={settings.bags} onChange={e => onChange({ ...settings, bags: e.target.checked })} />Coins my wallet holds</label>
  </fieldset>;
}

/** The account's recent dev sell alerts, newest first, each with its level and a link to the coin. */
export function SellAlerts({ alerts, nowSec }: { alerts: readonly Alert[]; nowSec: number }) {
  if (!alerts.length) return <p className="empty">No dev or insider sells on your coins yet. When one passes the thresholds below, it shows up here and in your alerts.</p>;
  return <ol className="ds-alerts">{alerts.map(a => {
    const ts = Math.floor(Date.parse(a.ts) / 1000);
    return <li key={a.id} className="ds-alert">
      <div className="ds-alert-head">
        <span className={`ds-level ${a.level === 'danger' ? 'danger' : 'monitor'}`}>{a.level === 'danger' ? 'Danger' : 'Monitor'}</span>
        {a.symbol?.text && <UntrustedText value={a.symbol} className="ds-sym" />}
        <time dateTime={a.ts}>{formatAge(nowSec - ts)} ago</time>
      </div>
      <p className="ds-title"><UntrustedText value={{ text: a.title, flags: [], truncated: false }} /></p>
      <p className="ds-body"><UntrustedText value={{ text: a.body, flags: [], truncated: false }} /></p>
      {a.coin && <Link className="btn ds-open" to={`/coin/${a.coin}`}>Check the coin</Link>}
    </li>;
  })}</ol>;
}

export function RulesList({ rules }: { rules: DevSellRules }) {
  return <ul className="ds-rules">{rulesText(rules).map(t => <li key={t}>{t}</li>)}</ul>;
}

export default function DevSells() {
  const owner = useWatch(s => s.owner), live = useWatch(s => s.alerts), signedIn = !!owner;
  const [settings, setSettings] = useState<DevSellSettings | null>(null), [recent, setRecent] = useState<Alert[]>([]), [rules, setRules] = useState<DevSellRules>(DEFAULT_RULES);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [nowSec, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!signedIn) { setSettings(null); setRecent([]); return; }
    const controller = new AbortController();
    fetchParsed('/dev-sell-alerts', AccountViewSchema, { signal: controller.signal })
      .then(r => { setSettings(r.settings); setRecent(r.recent); setRules(r.rules); })
      .catch(e => { if (!controller.signal.aborted) setError(message(e, 'Could not load your dev sell alerts.')); });
    return () => controller.abort();
  }, [owner, signedIn]);
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 15_000); return () => clearInterval(t); }, []);
  const alerts = useMemo(() => mergeAlerts(recent, live), [recent, live]);

  const change = (next: DevSellSettings) => {
    const before = settings;
    setSettings(next); setBusy(true); setError(null);
    fetchParsed('/dev-sell-alerts/settings', SettingsSchema, { method: 'PUT', body: next })
      .then(setSettings).catch(e => { setSettings(before); setError(message(e, 'Could not save. Your previous choice was kept.')); }).finally(() => setBusy(false));
  };

  return <div className="shell-page ds-page">
    <div className="page-head"><h1>Dev sells</h1>
      <p>Get an alert the moment a coin&rsquo;s dev or its insiders sell: the deployer, wallets tied to it by funding, launch snipers and bundled buyers. A sell says what a wallet did, not what the coin will do: check the coin before you trade.</p></div>
    {!signedIn ? <div className="connect-card ds-guest"><p>Connect and verify your wallet to get dev sell alerts for the coins you watch and the coins your wallet holds. Any coin page also lists its dev and insider sells, signed in or not.</p>
      <button className="btn" onClick={() => window.dispatchEvent(new Event('eko:open-wallet'))}>Connect wallet</button></div>
      : settings && <SourceToggles settings={settings} busy={busy} onChange={change} />}
    {error && <p className="ds-error" role="alert">{error}</p>}
    <div className="ds-grid">
      {signedIn && <section className="ds-panel" aria-labelledby="ds-recent-title"><h2 id="ds-recent-title">Recent alerts</h2>
        {settings ? <SellAlerts alerts={alerts} nowSec={nowSec} /> : !error && <p role="status">Loading alerts…</p>}
        <p className="ds-meta">Alerts appear in the alerts drawer while EKO is open. <button className="btn" onClick={() => window.dispatchEvent(new Event('eko:open-alerts'))}>Open alerts</button></p></section>}
      <section className="ds-panel" aria-labelledby="ds-rules-title"><h2 id="ds-rules-title">When it alerts</h2>
        <RulesList rules={rules} />
        <p className="ds-meta">Wallets tied to the dev, and bundles found by funding, count only where EKO has traced who first funded them. Holdings are read from the transfers EKO follows.</p></section>
    </div>
  </div>;
}
