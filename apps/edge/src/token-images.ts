import { z } from 'zod';

const MISS_MS = 10 * 60_000, HIT_MS = 60 * 60_000, POLL_MS = 60_000;
const PairImageSchema = z.object({
  chainId: z.string(),
  baseToken: z.object({ address: z.string() }),
  info: z.object({ imageUrl: z.unknown().optional() }).nullish(),
});

function imageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'cdn.dexscreener.com' && !url.username && !url.password && !url.port) return url.href;
  } catch { /* Missing or malformed artwork uses the monogram. */ }
  return undefined;
}

/** Background enrichment only: reads never fetch or wait, including while an entry is being refreshed. */
export class TokenImageCache {
  private readonly entries = new Map<string, { url?: string; retryAt: number }>();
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
        // Errors also back off for ten minutes; retain a previously accepted image during an outage.
        for (const address of batch) this.entries.set(address, { url: this.get(address), retryAt: this.now() + MISS_MS });
        const controller = new AbortController();
        this.controller = controller;
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          const response = await this.fetch(`https://api.dexscreener.com/tokens/v1/${this.dexChain}/${batch.join(',')}`, { signal: controller.signal, redirect: 'error' });
          if (!response.ok) continue;
          const data: unknown = await response.json();
          if (!Array.isArray(data) || controller.signal.aborted) continue;
          const images = new Map<string, string>(), wanted = new Set(batch);
          for (const value of data) {
            const pair = PairImageSchema.safeParse(value);
            if (!pair.success || pair.data.chainId !== this.dexChain) continue;
            // Pair artwork belongs to its base token, never the quote token.
            const address = pair.data.baseToken.address.toLowerCase(), url = imageUrl(pair.data.info?.imageUrl);
            if (wanted.has(address) && url && !images.has(address)) images.set(address, url);
          }
          for (const address of batch) {
            const url = images.get(address);
            this.entries.set(address, { url, retryAt: this.now() + (url ? HIT_MS : MISS_MS) });
          }
        } catch { /* Optional artwork must not affect the edge when the provider is unavailable. */ }
        finally { clearTimeout(timeout); this.controller = undefined; }
      }
    } finally { this.running = false; }
  }
}
