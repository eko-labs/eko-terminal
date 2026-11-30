import { z } from 'zod';
import { AlertSchema, type Alert } from '@eko/shared';

/**
 * Dev sell alerts (flag `dev_sell_alerts`). Mirrors apps/edge/src/features/dev_sell_alerts: the account's settings and
 * recent alerts (/v1/dev-sell-alerts) and a coin's dev and insider sells (/v2/coins/:address/dev-sells).
 */
const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const ROLES = ['dev', 'linked', 'bundle', 'sniper'] as const;
export type InsiderRole = (typeof ROLES)[number];
const Role = z.enum(ROLES);

/** One wallet's role, as a badge reads, and what it means. */
export const ROLE_META: Record<InsiderRole, { word: string; hint: string }> = {
  dev: { word: 'Dev', hint: 'The wallet that deployed the coin' },
  linked: { word: 'Tied to dev', hint: 'First funded by the dev, or by the wallet that funded the dev' },
  bundle: { word: 'Bundle', hint: 'Bought in the first blocks in one block with others, or funded with them by one wallet' },
  sniper: { word: 'Sniper', hint: 'Bought in the launch blocks' },
};

export const SettingsSchema = z.object({ watched: z.boolean(), bags: z.boolean() });
export type DevSellSettings = z.infer<typeof SettingsSchema>;
export const RulesSchema = z.object({
  minSupplyShare: z.number(), minPositionShare: z.number(), dangerSupplyShare: z.number(), devDangerPosition: z.number(),
  windowSec: z.number(), cooldownSec: z.number(), perHour: z.number(),
});
export type DevSellRules = z.infer<typeof RulesSchema>;
export const AccountViewSchema = z.object({ settings: SettingsSchema, recent: z.array(AlertSchema), rules: RulesSchema });
export type AccountView = z.infer<typeof AccountViewSchema>;

export const CoinSellSchema = z.object({
  wallet: Address, roles: z.array(Role).min(1), soldShare: z.number().nonnegative(), ofPosition: z.number().nonnegative(), heldShare: z.number().nonnegative(),
  native: z.number().nonnegative(), usd: z.number().nullable(), ts: z.number(), tx: z.string(),
});
export type CoinSell = z.infer<typeof CoinSellSchema>;
export const CoinSellsSchema = z.object({
  version: z.literal(2), coin: Address, asOfBlock: z.number(), native: z.string(), minShare: z.number(), rows: z.array(CoinSellSchema),
  dev: z.object({ wallet: Address, soldShare: z.number(), sells: z.number().int().nonnegative() }),
  insiders: z.partialRecord(Role, z.number().int().nonnegative()), unavailable: z.array(z.enum(['funding'])),
});
export type CoinSells = z.infer<typeof CoinSellsSchema>;

/** The thresholds as the edge ships them (shown before the account's own reply arrives). */
export const DEFAULT_RULES: DevSellRules = { minSupplyShare: 0.01, minPositionShare: 0.1, dangerSupplyShare: 0.05, devDangerPosition: 0.5, windowSec: 300, cooldownSec: 600, perHour: 20 };

/** "42%", "6.1%", "0.4%": whole numbers from 10% up. */
export const pct = (share: number) => { const v = share * 100; return `${v >= 10 ? Math.round(v) : Number(v.toFixed(1))}%`; };
/** "1.8", "0.41", "150": two significant digits under 100. */
export const amount = (n: number) => String(n >= 100 ? Math.round(n) : Number(n.toPrecision(2)));
export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const mainRole = (roles: readonly InsiderRole[]): InsiderRole => ROLES.find(r => roles.includes(r)) ?? 'sniper';

/** The rules in one sentence each, from the edge's figures. */
export function rulesText(r: DevSellRules): string[] {
  return [
    `An alert needs at least ${pct(r.minSupplyShare)} of supply sold, and at least ${pct(r.minPositionShare)} of what the sellers held. Sells by the same group within ${Math.round(r.windowSec / 60)} minutes are added up; smaller sells are left out.`,
    `Danger from ${pct(r.dangerSupplyShare)} of supply, or when the dev sells ${pct(r.devDangerPosition)} or more of what they held. Monitor otherwise.`,
    `At most one alert per coin every ${Math.round(r.cooldownSec / 60)} minutes for the dev, and one for the other insiders, unless it grows to Danger; at most ${r.perHour} an hour.`,
  ];
}

/** The account's dev sell alerts, newest first: the edge's list and those that arrived since, without repeats. */
export function mergeAlerts(recent: readonly Alert[], live: readonly Alert[], limit = 20): Alert[] {
  const byId = new Map<string, Alert>();
  for (const a of [...recent, ...live]) if (a.kind === 'dev_sell') byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, limit);
}
