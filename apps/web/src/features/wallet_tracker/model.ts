import { z } from 'zod';
import { AddressSchema, UntrustedSchema, type Untrusted } from '@eko/shared';
import { toUntrusted } from '@eko/untrusted';

/** Mirrors apps/edge/src/features/wallet_tracker: the API the page reads. */
export const MAX_SIGNED_IN = 50, MAX_ANONYMOUS = 3, NICKNAME_MAX = 32;

export const TrackedWalletSchema = z.object({ wallet: AddressSchema, nickname: UntrustedSchema, alerts: z.boolean(), createdAt: z.number().optional() });
export type TrackedWallet = z.infer<typeof TrackedWalletSchema>;
export const TrackedListSchema = z.object({ items: z.array(TrackedWalletSchema), limit: z.number().int().positive() });
export const FeedRowSchema = z.object({
  wallet: AddressSchema, nickname: UntrustedSchema.optional(), coin: AddressSchema, symbol: UntrustedSchema,
  side: z.enum(['buy', 'sell']), native: z.number().nonnegative().optional(), usd: z.number().nullable(), ts: z.number(), tx: z.string(),
  verdict: z.enum(['clear', 'monitor', 'danger', 'pending']),
});
export type FeedRow = z.infer<typeof FeedRowSchema>;
export const FeedSchema = z.object({ rows: z.array(FeedRowSchema) });

/** Nicknames are user text: control characters out, whitespace collapsed, at most NICKNAME_MAX characters. */
export function cleanNickname(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, NICKNAME_MAX);
}
export const asUntrusted = (text: string): Untrusted => toUntrusted(text, NICKNAME_MAX);
export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Checks an address typed or pasted in; returns it lowercased, or an error to show. */
export function parseWallet(raw: string): { wallet: string } | { error: string } {
  const value = raw.trim();
  const parsed = AddressSchema.safeParse(value);
  return parsed.success ? { wallet: parsed.data.toLowerCase() } : { error: 'Enter a wallet address: 0x followed by 40 letters and numbers.' };
}

/** Signed-out visitors keep up to MAX_ANONYMOUS wallets in this browser only. */
const KEY = 'eko.trackedWallets.v1';
const LocalSchema = z.array(z.object({ wallet: AddressSchema, nickname: z.string().max(200) })).max(MAX_ANONYMOUS * 4);
export interface LocalWallet { wallet: string; nickname: string }
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const storage = (): Store | null => { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; } };

export function loadLocal(store: Store | null = storage()): LocalWallet[] {
  try {
    const parsed = LocalSchema.safeParse(JSON.parse(store?.getItem(KEY) ?? '[]'));
    return parsed.success ? parsed.data.slice(0, MAX_ANONYMOUS).map(w => ({ wallet: w.wallet.toLowerCase(), nickname: cleanNickname(w.nickname) })) : [];
  } catch { return []; }
}
export function saveLocal(list: LocalWallet[], store: Store | null = storage()) {
  try { store?.setItem(KEY, JSON.stringify(list.slice(0, MAX_ANONYMOUS))); } catch { /* private mode or full: the list lives for this visit */ }
}
/** Add (or rename) a wallet in the browser list; refuses a fourth. */
export function addLocal(list: LocalWallet[], wallet: string, nickname: string): LocalWallet[] | { error: string } {
  const at = list.findIndex(w => w.wallet === wallet), entry = { wallet, nickname: cleanNickname(nickname) };
  if (at >= 0) return list.map((w, i) => i === at ? entry : w);
  if (list.length >= MAX_ANONYMOUS) return { error: `Without signing in you can track ${MAX_ANONYMOUS} wallets. Connect your wallet to track up to ${MAX_SIGNED_IN}.` };
  return [entry, ...list];
}
/** A browser-kept wallet in the same shape as a signed-in account's. */
export const localItem = (w: LocalWallet): TrackedWallet => ({ wallet: w.wallet as TrackedWallet['wallet'], nickname: asUntrusted(w.nickname), alerts: false });
