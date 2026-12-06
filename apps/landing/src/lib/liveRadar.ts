import { useEffect, useState } from "react";
import profiles from "../../../web/src/mocks/demo/radar-profiles.json";
import { PLAYBOOK_LABELS } from "../../../../packages/shared/src/score";

/** One coin as the landing's Radar previews show it, from the live feed or from the frozen sample. */
export type PreviewCoin = {
  address: string;
  symbol: string;
  name: string;
  verdict: "clear" | "monitor" | "danger";
  score: number | null;
  change1h: number;
  series: number[];
  /** The live feed: share of the last hour's dollars that bought. The sample: agent share of the flow. */
  flowPct: number | null;
  liquidityUsd: number | null;
  exit1k: number | null;
  watchFor: string | null;
  summary: string;
};
export type RadarPreview = {
  live: boolean;
  /** The chain block the newest reading was taken at (live only). */
  block: number | null;
  coins: PreviewCoin[];
  /** Coins the Radar follows. */
  total: number;
  scannedToday: number;
  honeypotsRefused: number;
  dangerNow: number;
};

/** A scam playbook in the terminal's own words ("Top-heavy holders"), one map shared with the app. */
const playbook = (id: string) => {
  if (PLAYBOOK_LABELS[id]) return PLAYBOOK_LABELS[id];
  const words = id.replaceAll("_", " ");
  return words[0].toUpperCase() + words.slice(1);
};

/** The frozen demo profiles, shown only when the live feed cannot be reached. */
export const SAMPLE_PREVIEW: RadarPreview = {
  live: false,
  block: null,
  total: profiles.length,
  scannedToday: 1204,
  honeypotsRefused: 37,
  dangerNow: profiles.filter((p) => p.verdict === "danger").length,
  coins: profiles.map((p) => ({
    address: p.address,
    symbol: p.symbol,
    name: p.name,
    verdict: p.verdict as PreviewCoin["verdict"],
    score: p.composite,
    change1h: p.change1h,
    series: p.series,
    flowPct: Math.round((p.flow.agent + p.flow.likely) * 100),
    liquidityUsd: p.liquidity,
    exit1k: p.exit["1000"],
    watchFor: p.matches[0] ? playbook(p.matches[0].id) : null,
    summary: p.summary,
  })),
};

type LiveRow = {
  address?: unknown; symbol?: { text?: unknown }; name?: { text?: unknown }; verdict?: unknown;
  ekoScore?: { value?: unknown; cappedBy?: unknown }; change1hPct?: unknown; spark8h?: unknown;
  liquidityUsd?: unknown;
  flow?: { activity?: { buyUsd?: unknown; sellUsd?: unknown } }; exitCost1kPct?: unknown; topPlaybook?: unknown;
  lastChecked?: { block?: unknown }; verdictPending?: unknown; sellCheck?: { status?: unknown };
};
type LivePayload = {
  rows?: LiveRow[];
  totals?: { coins?: unknown; evaluatedToday?: unknown; honeypotsRefused?: unknown; danger?: unknown };
};
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const VERDICTS = new Set(["clear", "monitor", "danger"]);

function coinOf(r: LiveRow): PreviewCoin | null {
  const symbol = r.symbol?.text, name = r.name?.text;
  if (typeof r.address !== "string" || typeof symbol !== "string" || !VERDICTS.has(r.verdict as string) || r.verdictPending === true) return null;
  const buy = num(r.flow?.activity?.buyUsd), sell = num(r.flow?.activity?.sellUsd);
  const score = num(r.ekoScore?.value), watch = typeof r.topPlaybook === "string" ? playbook(r.topPlaybook) : null;
  const capped = typeof r.ekoScore?.cappedBy === "string" ? r.ekoScore.cappedBy : null;
  const series = Array.isArray(r.spark8h) ? r.spark8h.filter((v): v is number => typeof v === "number") : [];
  return {
    address: r.address,
    symbol,
    name: typeof name === "string" ? name : symbol,
    verdict: r.verdict as PreviewCoin["verdict"],
    score,
    change1h: num(r.change1hPct) ?? 0,
    series: series.length > 1 ? series : [0, 0],
    flowPct: buy !== null && sell !== null && buy + sell > 0 ? Math.round((buy / (buy + sell)) * 100) : null,
    liquidityUsd: num(r.liquidityUsd),
    exit1k: r.sellCheck?.status === "refused" ? null : num(r.exitCost1kPct),
    watchFor: watch,
    summary: watch
      ? `Watch for: ${watch}.${score !== null ? ` EKO score ${score}${capped ? `, held down by ${capped.toLowerCase()}` : ""}.` : ""}`
      : `No scam playbook matched at the last reading.${score !== null ? ` EKO score ${score}.` : ""}`,
  };
}

function parseRadarPayload(d: LivePayload | null): RadarPreview | null {
  const coins = (d?.rows ?? []).map(coinOf).filter((c): c is PreviewCoin => c !== null);
  if (coins.length < 3) return null;
  const block = Math.max(0, ...(d?.rows ?? []).map((r) => num(r.lastChecked?.block) ?? 0));
  return {
    live: true,
    block: block || null,
    coins,
    total: num(d?.totals?.coins) ?? coins.length,
    scannedToday: num(d?.totals?.evaluatedToday) ?? coins.length,
    honeypotsRefused: num(d?.totals?.honeypotsRefused) ?? 0,
    dangerNow: num(d?.totals?.danger) ?? coins.filter((c) => c.verdict === "danger").length,
  };
}

/** Inline snapshot written by apps/edge into the landing HTML so first paint is already live (no sample flash). */
let inlined: RadarPreview | null | undefined;
function readInlineRadar(): RadarPreview | null {
  if (inlined !== undefined) return inlined;
  if (typeof document === "undefined") return (inlined = null);
  const el = document.getElementById("eko-radar");
  if (!el?.textContent) return (inlined = null);
  try {
    return (inlined = parseRadarPayload(JSON.parse(el.textContent) as LivePayload));
  } catch {
    return (inlined = null);
  }
}

/** One read of the live Radar per page load, shared by every preview on it. */
let loaded: Promise<RadarPreview | null> | null = null;
export const loadRadar = () =>
  (loaded ??= fetch("/v1/radar")
    .then((r) => (r.ok ? r.json() : null))
    .then((d: LivePayload | null) => parseRadarPayload(d))
    .catch(() => null));

/** The live Radar when it answers (from the inline snapshot on first paint, or /v1/radar), else the labelled sample. */
export function useRadarPreview(): RadarPreview {
  const [view, setView] = useState<RadarPreview>(() => readInlineRadar() ?? SAMPLE_PREVIEW);
  useEffect(() => {
    let on = true;
    void loadRadar().then((v) => { if (on && v) setView(v); });
    return () => { on = false; };
  }, []);
  return view;
}

const SAMPLE_CHOICES = ["GHOST", "ORBIT", "FROG"];
/** Three coins to inspect: live, one of each verdict where the feed has them; else the sample's three. */
export function pickThree(coins: PreviewCoin[], live: boolean): PreviewCoin[] {
  if (!live) return SAMPLE_CHOICES.map((symbol) => coins.find((p) => p.symbol === symbol)!);
  const out = (["monitor", "clear", "danger"] as const).map((v) => coins.find((c) => c.verdict === v)).filter((c): c is PreviewCoin => !!c);
  for (const c of coins) if (out.length < 3 && !out.includes(c)) out.push(c);
  return out;
}

export const blockLabel = (n: number) => n.toLocaleString("en-US");

export type LiveQuotePreview = {
  coin: string;
  amountUsd: number;
  venue: string;
  decision: "allow" | "warn" | "refuse";
  priceImpactBps: number;
  checksPassed: number;
  checksTotal: number;
  asOfBlock: number | null;
};

type RawQuotePayload = {
  coin?: unknown;
  amountUsd?: unknown;
  route?: { venue?: unknown };
  priceImpactBps?: unknown;
  asOfBlock?: unknown;
  guard?: { decision?: unknown; checks?: Array<{ status?: unknown }> };
};

let quoteLoadedFor: string | null = null;
let quotePromise: Promise<LiveQuotePreview | null> | null = null;

function parseQuote(raw: RawQuotePayload | null): LiveQuotePreview | null {
  if (!raw || typeof raw.coin !== "string") return null;
  const decision = raw.guard?.decision;
  if (decision !== "allow" && decision !== "warn" && decision !== "refuse") return null;
  const checks = Array.isArray(raw.guard?.checks) ? raw.guard.checks : [];
  const checksPassed = checks.filter((c) => c?.status === "ok" || c?.status === "pass").length;
  return {
    coin: raw.coin,
    amountUsd: num(raw.amountUsd) ?? 25,
    venue: typeof raw.route?.venue === "string" ? raw.route.venue : "uniswap_v4",
    decision,
    priceImpactBps: num(raw.priceImpactBps) ?? 0,
    checksPassed,
    checksTotal: checks.length,
    asOfBlock: num(raw.asOfBlock),
  };
}

/** One read-only walletless guarded quote per page load, proving live route simulation on the landing page. */
export function loadLiveQuote(address: string): Promise<LiveQuotePreview | null> {
  if (quoteLoadedFor === address && quotePromise) return quotePromise;
  quoteLoadedFor = address;
  quotePromise = fetch("/v1/trade/quote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ coin: address, side: "buy", amountUsd: 25, slippageBps: 100, riskMode: "balanced" }),
  })
    .then((r) => (r.ok ? (r.json() as Promise<RawQuotePayload>) : null))
    .then(parseQuote)
    .catch(() => null);
  return quotePromise;
}

export function useLiveQuote(address: string | null): LiveQuotePreview | null {
  const [quote, setQuote] = useState<LiveQuotePreview | null>(null);
  useEffect(() => {
    if (!address) return;
    let on = true;
    void loadLiveQuote(address).then((q) => {
      if (on && q) setQuote(q);
    });
    return () => {
      on = false;
    };
  }, [address]);
  return quote;
}
