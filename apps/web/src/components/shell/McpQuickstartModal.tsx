import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { RadarRowSchema, ScanResultSchema, type RadarRow, type ScanResult } from '@eko/shared';
import { z } from 'zod';
import { fetchParsed } from '../../lib/api';
import { Link } from '../../lib/Link';
import { inertText, UntrustedText } from '../ui';
import './shell.css';

export type McpTabId = 'claude_desktop' | 'cursor' | 'generic_http';

export interface McpSetupTab {
  id: McpTabId;
  label: string;
  config: string;
  hint: string;
}

const RadarTopSchema = z.object({ rows: z.array(RadarRowSchema) });

export function resolveMcpUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin && /^https?:\/\//.test(window.location.origin)) {
    return `${window.location.origin}/mcp`;
  }
  return 'https://ekoterminal.com/mcp';
}

export function buildMcpConfigs(mcpUrl: string): McpSetupTab[] {
  return [
    {
      id: 'claude_desktop',
      label: 'Claude Desktop',
      config: JSON.stringify(
        {
          mcpServers: {
            eko: {
              command: 'npx',
              args: ['-y', 'mcp-remote', mcpUrl],
            },
          },
        },
        null,
        2,
      ),
      hint: 'Add to Settings -> Developer -> Edit Config and restart Claude Desktop (requires Node.js 18+).',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      config: JSON.stringify(
        {
          mcpServers: {
            eko: {
              url: mcpUrl,
            },
          },
        },
        null,
        2,
      ),
      hint: 'Paste into .cursor/mcp.json (project) or ~/.cursor/mcp.json (global), then reload MCP servers.',
    },
    {
      id: 'generic_http',
      label: 'Generic HTTP MCP',
      config: JSON.stringify(
        {
          mcpServers: {
            eko: {
              type: 'http',
              url: mcpUrl,
            },
          },
        },
        null,
        2,
      ),
      hint: 'Stateless Streamable HTTP (POST /mcp, JSON-RPC 2.0). Add Authorization: Bearer eko_... from Mission Control for preflight and trade_prepare.',
    },
  ];
}

export function formatCheckCoinPreview(result: ScanResult): Record<string, unknown> {
  if (result.status !== 'ready' || !result.card) {
    return {
      status: result.status,
      id: result.id,
      ...(result.message ? { message: result.message } : {}),
      ...(result.candidates?.length
        ? {
            candidates: result.candidates.slice(0, 5).map(c => ({
              address: c.address,
              symbol: inertText(c.symbol.text),
              verdict: c.verdict,
            })),
          }
        : {}),
    };
  }
  const { card } = result;
  const sellCheck = card.meta?.tradeability?.unavailable
    ? 'unavailable'
    : card.tradeability.honeypot
      ? 'refused'
      : 'passed';
  return {
    tool: 'coin_verdict',
    coin: card.identity.address,
    symbol: inertText(card.identity.symbol.text),
    level: card.verdict.level,
    asOfBlock: card.verdict.asOfBlock,
    sellCheck,
    exitCostPct: card.tradeability.exitCostPct,
    reasons: card.verdict.reasons,
    receipt: card.verdict.receipt,
    ...(card.ekoScore ? { ekoScore: { value: card.ekoScore.value, band: card.ekoScore.band } } : {}),
  };
}

function McpQuickstartDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const inputId = useId();
  const mcpUrl = useMemo(() => resolveMcpUrl(), []);
  const tabs = useMemo(() => buildMcpConfigs(mcpUrl), [mcpUrl]);
  const [tab, setTab] = useState<McpTabId>('claude_desktop');
  const [copied, setCopied] = useState(false);

  const [samples, setSamples] = useState<RadarRow[]>([]);
  const [samplesLoading, setSamplesLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLevel, setPreviewLevel] = useState<string | null>(null);
  const [previewJson, setPreviewJson] = useState<string | null>(null);
  const scanAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    setSamplesLoading(true);
    void fetchParsed('/v2/radar', RadarTopSchema, { signal: ac.signal })
      .then(data => {
        if (!ac.signal.aborted) {
          setSamples(data.rows.slice(0, 3));
          setSamplesLoading(false);
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) setSamplesLoading(false);
      });
    return () => ac.abort();
  }, []);

  useEffect(() => () => scanAbort.current?.abort(), []);

  const activeTab = tabs.find(t => t.id === tab) ?? tabs[0]!;

  const copyConfig = () => {
    void navigator.clipboard?.writeText(activeTab.config).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }).catch(() => undefined);
  };

  const runCheckCoin = useCallback(async (raw: string) => {
    const q = raw.trim();
    if (!q) return;
    scanAbort.current?.abort();
    const ac = new AbortController();
    scanAbort.current = ac;
    setBusy(true);
    setPreviewError(null);
    try {
      const res = await fetchParsed(`/scan?q=${encodeURIComponent(q)}`, ScanResultSchema, { signal: ac.signal });
      if (ac.signal.aborted) return;
      const formatted = formatCheckCoinPreview(res);
      setPreviewLevel(res.status === 'ready' && res.card ? res.card.verdict.level : null);
      setPreviewJson(JSON.stringify(formatted, null, 2));
    } catch (err) {
      if (ac.signal.aborted) return;
      setPreviewLevel(null);
      setPreviewJson(null);
      setPreviewError((err as Error).message || 'Could not run check_coin.');
    } finally {
      if (!ac.signal.aborted) setBusy(false);
    }
  }, []);

  return (
    <dialog
      ref={ref}
      className="mcp-modal"
      aria-labelledby={titleId}
      onCancel={e => {
        e.preventDefault();
        onClose();
      }}
      onClick={e => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="mcp-modal-inner">
        <header className="mcp-head">
          <div>
            <span className="mcp-eyebrow">MCP · 30-SECOND SETUP</span>
            <h2 id={titleId}>Connect Agent (MCP)</h2>
            <p className="mcp-sub">Streamable HTTP MCP endpoint for live buyer-risk checks. Read tools need no key.</p>
          </div>
          <button type="button" className="btn btn-sm mcp-close" onClick={onClose} aria-label="Close">
            Close
          </button>
        </header>

        <section className="mcp-section" aria-label="Client configuration">
          <div className="mcp-tabs-row">
            <div className="mcp-tabs" role="tablist" aria-label="MCP client">
              {tabs.map(t => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={t.id === tab}
                  className="mcp-tab"
                  onClick={() => {
                    setTab(t.id);
                    setCopied(false);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <button type="button" className={`btn btn-sm mcp-copy${copied ? ' copied' : ''}`} onClick={copyConfig}>
              {copied ? 'Copied' : 'Copy Config'}
            </button>
          </div>

          <div className="mcp-code-wrap" role="tabpanel">
            <div className="mcp-endpoint">
              <span className="mcp-endpoint-tag">POST</span>
              <code>{mcpUrl}</code>
            </div>
            <pre className="mcp-code">
              <code>{activeTab.config}</code>
            </pre>
            <p className="mcp-hint">{activeTab.hint}</p>
            <p className="mcp-tools">
              <span>Tools:</span> <code>coin_verdict</code> · <code>coin_card</code> · <code>coins</code> · <code>watch</code> · <code>preflight</code> · <code>trade_prepare</code>
            </p>
          </div>
        </section>

        <section className="mcp-section mcp-preview" aria-label="Test check_coin">
          <div className="mcp-preview-head">
            <h3>Test check_coin</h3>
            <span className="mcp-preview-note">Calls live GET /v1/scan</span>
          </div>

          <div className="mcp-samples" aria-label="Live sample coins">
            <span className="mcp-samples-label">Live coins:</span>
            {samplesLoading && <span className="mcp-samples-empty">Loading…</span>}
            {!samplesLoading && samples.length === 0 && <span className="mcp-samples-empty">Paste any 0x address below.</span>}
            {samples.map(row => (
              <button
                key={row.address}
                type="button"
                className={`mcp-sample-btn mcp-lvl-${row.verdict}`}
                onClick={() => {
                  setQuery(row.address);
                  void runCheckCoin(row.address);
                }}
              >
                $<UntrustedText value={row.symbol} />
              </button>
            ))}
          </div>

          <form
            className="mcp-preview-form"
            onSubmit={e => {
              e.preventDefault();
              void runCheckCoin(query);
            }}
          >
            <label className="sr-only" htmlFor={inputId}>
              Token address or ticker
            </label>
            <input
              id={inputId}
              className="input mcp-preview-in"
              type="text"
              placeholder="Paste 0x token address or click a live coin"
              value={query}
              onChange={e => setQuery(e.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
            <button type="submit" className="btn btn-primary btn-sm mcp-run" disabled={busy || !query.trim()}>
              {busy ? 'Running…' : 'Run check_coin'}
            </button>
          </form>

          {previewError && (
            <p className="mcp-preview-err" role="alert">
              {previewError}
            </p>
          )}

          {previewJson && (
            <div className="mcp-preview-result">
              <div className="mcp-preview-meta">
                <span>Agent preflight payload</span>
                {previewLevel && <span className={`mcp-verdict mcp-lvl-${previewLevel}`}>{previewLevel}</span>}
              </div>
              <pre className="mcp-code mcp-preview-out">
                <code>{previewJson}</code>
              </pre>
            </div>
          )}
        </section>

        <footer className="mcp-foot">
          <Link to="/mission/connect" onClick={onClose}>
            Need an agent key for policy-gated preflight? Open Mission Control →
          </Link>
          <span>EKO never holds keys or signs orders.</span>
        </footer>
      </div>
    </dialog>
  );
}

export function McpQuickstartModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return <McpQuickstartDialog onClose={onClose} />;
}
