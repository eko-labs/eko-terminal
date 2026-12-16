import { useEffect, useState } from 'react';
import { z } from 'zod';
import { API_BASE, apiUrl, MOCKS } from '../lib/api';
import { coinLarpcheck, coinXSearch, safeExternalUrl, socialDisplayLabel, urlHostPreview, websiteDisplayLabel } from '../lib/coinLinks';
import { IconOut } from './icons';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CACHE_TTL_MS = 120_000;
const CACHE_MAX = 100;

const CoinSocialsResponseSchema = z.object({
  address: z.string(),
  source: z.string().optional(),
  websites: z.array(z.object({ label: z.string(), url: z.string() })).default([]),
  socials: z.array(z.object({ type: z.string(), url: z.string() })).default([]),
  headerUrl: z.string().optional(),
});

export interface ResolvedSocialLink {
  key: string;
  label: string;
  href: string;
  title: string;
}

const cache = new Map<string, { at: number; links: ResolvedSocialLink[] }>();

function cacheSet(key: string, links: ResolvedSocialLink[]): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { at: Date.now(), links });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
    else break;
  }
}

export function resolveCoinSocialLinks(data: { websites: { label: string; url: string }[]; socials: { type: string; url: string }[] }): ResolvedSocialLink[] {
  const out: ResolvedSocialLink[] = [];
  const seenHref = new Set<string>();
  for (const s of data.socials) {
    const href = safeExternalUrl(s.url);
    if (!href || seenHref.has(href)) continue;
    seenHref.add(href);
    const label = socialDisplayLabel(s.type);
    out.push({ key: `s:${s.type}:${href}`, label, href, title: `${label} · ${urlHostPreview(href)}` });
  }
  let webCount = 0;
  for (const w of data.websites) {
    if (webCount >= 2) break;
    const href = safeExternalUrl(w.url);
    if (!href || seenHref.has(href)) continue;
    seenHref.add(href);
    const baseLabel = websiteDisplayLabel(w.label);
    const label = out.some(item => item.label === baseLabel) ? (baseLabel === 'Web' ? 'Site' : baseLabel) : baseLabel;
    out.push({ key: `w:${href}`, label, href, title: `${label} · ${urlHostPreview(href)}` });
    webCount++;
  }
  return out;
}

function useCoinSocials(address: string): ResolvedSocialLink[] {
  const key = address.toLowerCase();
  const [links, setLinks] = useState<ResolvedSocialLink[]>(() => {
    const hit = cache.get(key);
    return hit && Date.now() - hit.at < CACHE_TTL_MS ? hit.links : [];
  });

  useEffect(() => {
    if (MOCKS || !ADDRESS.test(address)) { setLinks([]); return; }
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) { setLinks(hit.links); return; }
    setLinks([]);
    const ac = new AbortController();
    void fetch(apiUrl(API_BASE, `/coins/${address}/socials`), { signal: ac.signal, credentials: 'include' })
      .then(res => (res.ok ? res.json() : null))
      .then(body => {
        if (ac.signal.aborted || !body) return;
        const parsed = CoinSocialsResponseSchema.safeParse(body);
        if (!parsed.success) return;
        const resolved = resolveCoinSocialLinks(parsed.data);
        cacheSet(key, resolved);
        setLinks(resolved);
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [address, key]);

  return links;
}

/** DexScreener-sourced project links (X, Telegram, Website, Docs…) plus 1-click CA X search and Larpcheck link. */
export function CoinSocials({ address, variant }: { address: string; variant: 'full' | 'simple' }) {
  const links = useCoinSocials(address);
  const xSearch = coinXSearch(address);
  if (!xSearch) return null;
  const larpcheck = coinLarpcheck();
  const wrapClass = variant === 'simple' ? 'sv-tr-socials' : 'coin-socials';
  const pillClass = variant === 'simple' ? 'sv-tr-social' : 'coin-social-pill';
  const linkClass = variant === 'simple' ? 'sv-tr-link' : 'coin-elsewhere';
  const iconSize = variant === 'simple' ? 11 : undefined;

  return (
    <span className={wrapClass} aria-label="Project links">
      {links.map(item => (
        <a key={item.key} className={pillClass} href={item.href} target="_blank" rel="noopener noreferrer" title={item.title}>
          {item.label}<IconOut size={iconSize} />
        </a>
      ))}
      <a className={linkClass} href={xSearch.href} target="_blank" rel="noopener noreferrer" title={`Search ${address} on X`}>
        {xSearch.label}<IconOut size={iconSize} />
      </a>
      <a className={linkClass} href={larpcheck.href} target="_blank" rel="noopener noreferrer" title="Open Larpcheck to check this project's site or X">
        {larpcheck.label}<IconOut size={iconSize} />
      </a>
    </span>
  );
}
