import { CHAIN_NETWORK, NETWORKS, type ChainKey } from '@eko/shared';
import { CHAIN_KEY } from './chain';

export interface ElsewhereLink { label: 'DexScreener' | 'Explorer'; href: string }
export interface CoinActionLink { label: string; href: string }

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const BLOCKED_HOST_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.arpa', '.onion'];
const SOCIAL_LABELS: Record<string, string> = {
  twitter: 'X',
  telegram: 'TG',
  discord: 'Discord',
  tiktok: 'TikTok',
  github: 'GitHub',
  reddit: 'Reddit',
};

/**
 * Where to open a coin outside EKO. On Robinhood Chain a graduated coin trades in a Uniswap pool that DexScreener
 * lists (chain id "robinhood"); a coin still on the Pons curve is not listed there, so it opens the explorer's token
 * page. Other chains open the explorer from the build's network config. Only a well-formed address makes a link: the
 * address comes from the URL, so anything else returns null rather than reaching another site.
 */
export function coinElsewhere(address: string, stage: string | undefined, chain: ChainKey = CHAIN_KEY): ElsewhereLink | null {
  if (!ADDRESS.test(address)) return null;
  if (chain === 'robinhood' && stage === 'graduated') return { label: 'DexScreener', href: `https://dexscreener.com/robinhood/${address}` };
  return { label: 'Explorer', href: `${NETWORKS[CHAIN_NETWORK[chain]].explorerUrl}/token/${address}` };
}

/** The coin's contract on the chain's explorer, beside DexScreener: anyone can check the address EKO reads is real. */
export function coinExplorer(address: string, chain: ChainKey = CHAIN_KEY): ElsewhereLink | null {
  return ADDRESS.test(address) ? { label: 'Explorer', href: `${NETWORKS[CHAIN_NETWORK[chain]].explorerUrl}/token/${address}` } : null;
}

/** One-click X search for a contract address so traders can inspect mentions immediately. */
export function coinXSearch(address: string): CoinActionLink | null {
  return ADDRESS.test(address) ? { label: 'Search X', href: `https://x.com/search?q=${encodeURIComponent(address)}` } : null;
}

/** One-click external link to Larpcheck for manual project verification. */
export function coinLarpcheck(): CoinActionLink {
  return { label: 'Larpcheck', href: 'https://larpcheck.app' };
}

/** Defense-in-depth client-side validator for third-party project URLs (strictly https, public hostname, no credentials/port). */
export function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300 || CONTROL_CHARS.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    if (!host.includes('.') || host.includes(':') || host.startsWith('.') || host.endsWith('.')) return null;
    if (/^\d+(?:\.\d+)+$/.test(host)) return null;
    if (BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function socialDisplayLabel(type: string): string {
  return SOCIAL_LABELS[type.toLowerCase()] ?? 'Link';
}

export function websiteDisplayLabel(rawLabel: string): string {
  const s = rawLabel.trim().toLowerCase();
  if (/(?:docs|whitepaper|gitbook|wiki)/.test(s)) return 'Docs';
  if (/^(?:app|dapp|trade|terminal)$/.test(s)) return 'App';
  return 'Web';
}

export function urlHostPreview(href: string): string {
  try {
    const url = new URL(href);
    const host = url.hostname.replace(/^www\./, '');
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '').slice(0, 28) : '';
    return `${host}${path}`;
  } catch {
    return href;
  }
}

/** A block, an address or a transaction on the build's chain explorer. Only well-formed values make a link. */
export const explorerBlock = (block: number, chain: ChainKey = CHAIN_KEY) =>
  Number.isSafeInteger(block) && block >= 0 ? `${NETWORKS[CHAIN_NETWORK[chain]].explorerUrl}/block/${block}` : null;
export const explorerAddress = (address: string, chain: ChainKey = CHAIN_KEY) =>
  ADDRESS.test(address) ? `${NETWORKS[CHAIN_NETWORK[chain]].explorerUrl}/address/${address}` : null;
export const explorerTx = (hash: string, chain: ChainKey = CHAIN_KEY) =>
  /^0x[0-9a-fA-F]{64}$/.test(hash) ? `${NETWORKS[CHAIN_NETWORK[chain]].explorerUrl}/tx/${hash}` : null;
