import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CoinState, Tracker } from './tracker.js';

/**
 * Keeps the tracked coins through a restart. The tracker holds coins in memory only and a restart replays the last hour
 * of chain, while coins stay on the radar (and tradable) for a day. So every followed coin is written to a file on the
 * volume every minute and at shutdown, and handed back to the tracker at start (Tracker.restore, then the chain's
 * rebase for running balances such as a Pons curve's reserves).
 */
const VERSION = 1;
const CHUNK_ITEMS = 400;

const replacer = (_: string, v: unknown) => typeof v === 'bigint' ? { $n: v.toString() } : v;
const reviver = (_: string, v: unknown) => v && typeof v === 'object' && '$n' in v && Object.keys(v).length === 1 ? BigInt((v as { $n: string }).$n) : v;
const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

export function encodeCoins(coins: CoinState[], savedAt: number) { return JSON.stringify({ version: VERSION, savedAt, coins }, replacer); }

async function encodeArrayAsync<T>(items: readonly T[], sliceMs: number): Promise<string> {
  if (!items.length) return '[]';
  const chunks: string[] = [];
  let sliceStart = performance.now();
  for (let i = 0; i < items.length; i += CHUNK_ITEMS) {
    if (i > 0 && performance.now() - sliceStart >= sliceMs) { await yieldLoop(); sliceStart = performance.now(); }
    const slice = items.slice(i, i + CHUNK_ITEMS);
    const json = JSON.stringify(slice, replacer);
    chunks.push(json.slice(1, -1));
  }
  return `[${chunks.join(',')}]`;
}

/** Cooperative version of `encodeCoins` for background saves: yields between coins and large trade/flow slices so HTTP stays responsive. */
export async function encodeCoinsAsync(coins: CoinState[], savedAt: number, sliceMs = 8): Promise<string> {
  const head = `{"version":${VERSION},"savedAt":${JSON.stringify(savedAt)},"coins":[`;
  const parts: string[] = [];
  let sliceStart = performance.now();
  for (let i = 0; i < coins.length; i++) {
    if (i > 0 && performance.now() - sliceStart >= sliceMs) { await yieldLoop(); sliceStart = performance.now(); }
    const coin = coins[i]!;
    if (coin.flows.length <= CHUNK_ITEMS && coin.trades.length <= CHUNK_ITEMS) {
      parts.push(JSON.stringify(coin, replacer));
      continue;
    }
    // Snapshot the arrays before yielding so concurrent ticks cannot mutate lengths mid-slice.
    const flows = coin.flows.slice(), trades = coin.trades.slice();
    const { flows: _f, trades: _t, ...rest } = coin;
    const base = JSON.stringify(rest, replacer);
    const flowsJson = await encodeArrayAsync(flows, sliceMs);
    const tradesJson = await encodeArrayAsync(trades, sliceMs);
    parts.push(`${base.slice(0, -1)},"trades":${tradesJson},"flows":${flowsJson}}`);
    sliceStart = performance.now();
  }
  return `${head}${parts.join(',')}]}`;
}

export function decodeCoins(text: string): CoinState[] {
  const parsed = JSON.parse(text, reviver) as { version?: number; coins?: CoinState[] };
  return parsed.version === VERSION && Array.isArray(parsed.coins) ? parsed.coins : [];
}

export class ColumnSnapshot {
  private writing = false;
  constructor(private readonly path: string, private readonly tracker: Tracker) {}

  /**
   * Every coin the tracker follows. A restart replays only the last hour, and EKO checks and trades only coins it
   * follows, so a coin left out here would drop off the radar (and out of trading) at every deploy until it aged out.
   */
  coins(): CoinState[] {
    return [...this.tracker.coins.values()];
  }

  /** The saved coins, or none when there is no file or it cannot be read. */
  load(): CoinState[] {
    try { return decodeCoins(readFileSync(this.path, 'utf8')); } catch { return []; }
  }

  /** Write in the background (one write at a time; a new file replaces the old only once complete). */
  async save(nowSec = Math.floor(Date.now() / 1000)): Promise<number> {
    if (this.writing) return 0;
    this.writing = true;
    try {
      const coins = this.coins();
      const text = await encodeCoinsAsync(coins, nowSec);
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, text); await rename(`${this.path}.tmp`, this.path);
      return coins.length;
    } finally { this.writing = false; }
  }

  /** At shutdown: write now, before the process exits. */
  saveSync(nowSec = Math.floor(Date.now() / 1000)): number {
    const coins = this.coins();
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.tmp`, encodeCoins(coins, nowSec)); renameSync(`${this.path}.tmp`, this.path);
    return coins.length;
  }
}
