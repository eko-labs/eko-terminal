import { z } from 'zod';

const MISS_MS = 10 * 60_000, HIT_MS = 60 * 60_000, POLL_MS = 60_000;
const MAX_ENTRIES = 1000, ON_DEMAND_LIMIT = 20, ON_DEMAND_WINDOW_MS = 60_000;
const MAX_URL_LEN = 300, MAX_CDN_URL_LEN = 512, MAX_WEBSITES = 3, MAX_SOCIALS = 5;

export type TokenSocialType = 'twitter' | 'telegram' | 'discord' | 'tiktok' | 'github' | 'reddit';
export interface TokenWebsite { label: string; url: string }
export interface TokenSocial { type: TokenSocialType; url: string }
export interface TokenSocials {
  websites: TokenWebsite[];
  socials: TokenSocial[];
  headerUrl?: string;
}

const SOCIAL_ORDER: readonly TokenSocialType[] = ['twitter', 'telegram', 'discord', 'tiktok', 'github', 'reddit'];
const SOCIAL_HOSTS: Record<TokenSocialType, ReadonlySet<string>> = {
  twitter: new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']),
  telegram: new Set(['t.me', 'www.t.me', 'telegram.me', 'telegram.dog']),
  discord: new Set(['discord.gg', 'discord.com', 'www.discord.com', 'discordapp.com']),
  tiktok: new Set(['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com']),
  github: new Set(['github.com', 'www.github.com']),
  reddit: new Set(['reddit.com', 'www.reddit.com', 'old.reddit.com']),
};
const BLOCKED_HOST_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.arpa', '.onion'];
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const PairMetaSchema = z.object({
  chainId: z.string(),
  baseToken: z.object({ address: z.string() }),
  info: z.object({
    imageUrl: z.unknown().optional(),
    header: z.unknown().optional(),
    websites: z.unknown().optional(),
    socials: z.unknown().optional(),
  }).nullish(),
});

function imageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_CDN_URL_LEN || CONTROL_CHARS.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'cdn.dexscreener.com' && !url.username && !url.password && !url.port) return url.href;
  } catch { /* Missing or malformed artwork uses the monogram. */ }
  return undefined;
}

export function sanitizeSocial(raw: unknown): TokenSocial | null {
  if (!raw || typeof raw !== 'object') return null;
  const { type: rawType, url: rawUrl } = raw as { type?: unknown; url?: unknown };
  if (typeof rawType !== 'string' || typeof rawUrl !== 'string') return null;
  const normalized = rawType.trim().toLowerCase();
  const type = (normalized === 'x' ? 'twitter' : normalized) as TokenSocialType;
  const hosts = SOCIAL_HOSTS[type];
  if (!hosts) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN || CONTROL_CHARS.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (!hosts.has(url.hostname.toLowerCase())) return null;
    if (url.pathname.length <= 1) return null;
    return { type, url: url.href };
  } catch {
    return null;
  }
}

export function sanitizeWebsite(raw: unknown): TokenWebsite | null {
  if (!raw || typeof raw !== 'object') return null;
  const { label: rawLabel, url: rawUrl } = raw as { label?: unknown; url?: unknown };
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN || CONTROL_CHARS.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    if (!host.includes('.') || host.includes(':') || host.startsWith('.') || host.endsWith('.')) return null;
    if (/^\d+(?:\.\d+)+$/.test(host)) return null;
    if (BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return null;
    const cleanLabel = typeof rawLabel === 'string'
      ? rawLabel.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24)
      : '';
    return { label: cleanLabel || 'Website', url: url.href };
  } catch {
    return null;
  }
}

function mergeSocials(target: TokenSocials, info: { header?: unknown; websites?: unknown; socials?: unknown } | null | undefined): void {
  if (!info) return;
  if (!target.headerUrl) {
    const header = imageUrl(info.header);
    if (header) target.headerUrl = header;
  }
  if (Array.isArray(info.websites)) {
    for (const item of info.websites) {
      if (target.websites.length >= MAX_WEBSITES) break;
      const site = sanitizeWebsite(item);
      if (site && !target.websites.some(w => w.url === site.url)) target.websites.push(site);
    }
  }
  if (Array.isArray(info.socials)) {
    for (const item of info.socials) {
      if (target.socials.length >= MAX_SOCIALS) break;
      const social = sanitizeSocial(item);
      if (social && !target.socials.some(s => s.type === social.type)) target.socials.push(social);
    }
    target.socials.sort((a, b) => SOCIAL_ORDER.indexOf(a.type) - SOCIAL_ORDER.indexOf(b.type));
  }
}

const emptySocials = (): TokenSocials => ({ websites: [], socials: [] });
const hasSocialsData = (s: TokenSocials | undefined): boolean => Boolean(s && (s.websites.length || s.socials.length || s.headerUrl));
const cloneSocials = (s: TokenSocials | undefined): TokenSocials => s
  ? { websites: s.websites.map(w => ({ ...w })), socials: s.socials.map(item => ({ ...item })), ...(s.headerUrl ? { headerUrl: s.headerUrl } : {}) }
  : emptySocials();

type CacheEntry = { url?: string; socials?: TokenSocials; retryAt: number };

/** Background enrichment + bounded on-demand social lookup for DexScreener metadata. */
export class TokenImageCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<TokenSocials>>();
  private readonly onDemandAt: number[] = [];
  private readonly dexChain: string | undefined;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private controller?: AbortController;
  private running = false;
  private stopped = false;

  constructor(chainId: number, options: { fetch?: typeof globalThis.fetch; now?: () => number } = {}) {
    this.dexChain = chainId === 4663 ? 'robinhood' : undefined;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  get(address: string): string | undefined { return this.entries.get(address.toLowerCase())?.url; }

  getSocials(address: string): TokenSocials | undefined {
    const entry = this.entries.get(address.toLowerCase());
    return entry?.socials ? cloneSocials(entry.socials) : undefined;
  }

  private put(address: string, entry: CacheEntry): void {
    if (this.entries.has(address)) this.entries.delete(address);
    this.entries.set(address, entry);
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
      else break;
    }
  }

  private parsePairs(data: unknown, wanted: ReadonlySet<string>): { images: Map<string, string>; socials: Map<string, TokenSocials> } {
    const images = new Map<string, string>();
    const socials = new Map<string, TokenSocials>();
    if (!Array.isArray(data)) return { images, socials };
    for (const value of data) {
      const pair = PairMetaSchema.safeParse(value);
      if (!pair.success || pair.data.chainId !== this.dexChain) continue;
      // Pair metadata belongs to its base token, never the quote token.
      const address = pair.data.baseToken.address.toLowerCase();
      if (!wanted.has(address)) continue;
      const url = imageUrl(pair.data.info?.imageUrl);
      if (url && !images.has(address)) images.set(address, url);
      const bucket = socials.get(address) ?? emptySocials();
      mergeSocials(bucket, pair.data.info);
      if (hasSocialsData(bucket)) socials.set(address, bucket);
    }
    return { images, socials };
  }

  /** On-demand lookup for a coin page: answers from cache first, coalesces concurrent callers, and enforces a global outbound cap. */
  async lookupSocials(address: string): Promise<TokenSocials> {
    if (!this.dexChain) return emptySocials();
    const key = address.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(key)) return emptySocials();
    const pending = this.inflight.get(key);
    if (pending) return pending.then(cloneSocials);
    const at = this.now();
    const cached = this.entries.get(key);
    if (cached && cached.retryAt > at) return cloneSocials(cached.socials);

    while (this.onDemandAt.length && at - this.onDemandAt[0]! >= ON_DEMAND_WINDOW_MS) this.onDemandAt.shift();
    if (this.onDemandAt.length >= ON_DEMAND_LIMIT) return cloneSocials(cached?.socials);
    this.onDemandAt.push(at);

    const job = (async (): Promise<TokenSocials> => {
      const prevUrl = this.entries.get(key)?.url;
      const prevSocials = this.entries.get(key)?.socials;
      this.put(key, { url: prevUrl, socials: prevSocials, retryAt: this.now() + MISS_MS });
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await this.fetch(`https://api.dexscreener.com/tokens/v1/${this.dexChain}/${key}`, { signal: controller.signal, redirect: 'error' });
        if (!response.ok) return cloneSocials(prevSocials);
        const data: unknown = await response.json();
        if (!Array.isArray(data) || controller.signal.aborted) return cloneSocials(prevSocials);
        const { images, socials } = this.parsePairs(data, new Set([key]));
        const url = images.get(key) ?? prevUrl;
        const found = socials.get(key);
        const hit = Boolean(url || hasSocialsData(found));
        this.put(key, { url, socials: found, retryAt: this.now() + (hit ? HIT_MS : MISS_MS) });
        return cloneSocials(found);
      } catch {
        return cloneSocials(prevSocials);
      } finally {
        clearTimeout(timeout);
      }
    })().finally(() => { this.inflight.delete(key); });

    this.inflight.set(key, job);
    return job.then(cloneSocials);
  }

  start(addresses: () => Iterable<string>): void {
    if (!this.dexChain || this.timer) return;
    this.stopped = false;
    const tick = () => { void this.refresh(addresses()); };
    this.timer = setInterval(tick, POLL_MS);
    this.timer.unref();
    tick();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
  }

  async refresh(addresses: Iterable<string>): Promise<void> {
    if (!this.dexChain || this.running || this.stopped) return;
    this.running = true;
    try {
      const at = this.now();
      const tracked = new Set(Array.from(addresses, a => a.toLowerCase()).filter(a => /^0x[0-9a-f]{40}$/.test(a)));
      for (const [address, entry] of this.entries) if (!tracked.has(address) && entry.retryAt <= at) this.entries.delete(address);
      const due = [...tracked].filter(a => (this.entries.get(a)?.retryAt ?? 0) <= at);
      for (let i = 0; i < due.length && !this.stopped; i += 30) {
        const batch = due.slice(i, i + 30);
        // Errors also back off for ten minutes; retain previously accepted artwork & socials during an outage.
        for (const address of batch) {
          const prev = this.entries.get(address);
          this.put(address, { url: prev?.url, socials: prev?.socials, retryAt: this.now() + MISS_MS });
        }
        const controller = new AbortController();
        this.controller = controller;
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          const response = await this.fetch(`https://api.dexscreener.com/tokens/v1/${this.dexChain}/${batch.join(',')}`, { signal: controller.signal, redirect: 'error' });
          if (!response.ok) continue;
          const data: unknown = await response.json();
          if (!Array.isArray(data) || controller.signal.aborted) continue;
          const { images, socials } = this.parsePairs(data, new Set(batch));
          for (const address of batch) {
            const url = images.get(address);
            const found = socials.get(address);
            this.put(address, { url, socials: found, retryAt: this.now() + (url ? HIT_MS : MISS_MS) });
          }
        } catch { /* Optional metadata must not affect the edge when the provider is unavailable. */ }
        finally { clearTimeout(timeout); this.controller = undefined; }
      }
    } finally { this.running = false; }
  }
}
