import { z } from 'zod';
import { AddressSchema, UntrustedSchema } from '@eko/shared';

/** GET /v2/devs/:address (apps/edge/src/features/dev_profile/profile.ts). */
const Level = z.enum(['clear', 'info', 'monitor', 'danger', 'pending']);
export const EndedSchema = z.enum(['unsellable', 'collapsed', 'dev_dumped', 'survived', 'still_trading', 'no_trades', 'pending']);
export type Ended = z.infer<typeof EndedSchema>;
const count = z.number().int().nonnegative();
const iso = z.iso.datetime();
export const DevLaunchSchema = z.object({
  token: AddressSchema, name: UntrustedSchema, symbol: UntrustedSchema, launchpad: z.string(), launchedAt: iso, block: z.number().int().nonnegative(),
  firstVerdict: Level.nullable(), strongestVerdict: Level.nullable(), flags: z.array(z.object({ id: z.string(), level: z.string() })),
  ended: EndedSchema, endedAt: iso.nullable(), source: z.enum(['live', 'replay']).nullable(),
});
const Wallet = z.object({ address: AddressSchema, launches: count });
export const DevProfileSchema = z.object({
  address: AddressSchema, available: z.boolean(),
  summary: z.object({ launches: count, danger: count, stillTrading: count,
    ended: z.object({ unsellable: count, collapsed: count, dev_dumped: count, survived: count, no_trades: count, pending: count }) }),
  launches: z.array(DevLaunchSchema), truncated: z.boolean(),
  funding: z.object({ status: z.enum(['traced', 'none', 'pending']),
    funders: z.array(Wallet.extend({ fundedAt: iso.nullable(), tx: z.string().nullable(), hub: z.boolean() })) }),
  crew: z.array(Wallet.extend({ relation: z.enum(['same_funder', 'funded_by_this']) })),
  coverage: z.object({ since: iso.nullable(), horizon: z.literal('24h') }),
});
export type DevProfile = z.infer<typeof DevProfileSchema>;
export type DevLaunch = z.infer<typeof DevLaunchSchema>;

/** What each ending says, and what was measured to say it (never a guess about intent). */
export const ENDED: Record<Ended, { label: string; detail: string; bad?: true }> = {
  unsellable: { label: 'Sell check failed', detail: 'A buy-then-sell check could not sell this coin.', bad: true },
  collapsed: { label: 'Price collapsed', detail: 'Within 24 hours the price fell 90% or more from its peak while the deployer and its linked wallets sold.', bad: true },
  dev_dumped: { label: 'Dev dumped', detail: 'In the first hour the deployer and its linked wallets sold over half of what they bought or held (at least 1% of supply).', bad: true },
  survived: { label: 'Survived 24 h', detail: 'None of the above was measured in its first 24 hours.' },
  still_trading: { label: 'Still trading', detail: 'No bad outcome recorded, and EKO saw a trade in the last hour.' },
  no_trades: { label: 'Never traded', detail: 'Nobody traded it beyond its launch, so there was nothing to measure.' },
  pending: { label: 'No outcome yet', detail: 'Outcomes are measured 24 hours after launch.' },
};

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const when = (iso: string | null) => iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—';
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "12 launches, 9 reached Danger, 2 still trading". */
export function summaryLine(s: DevProfile['summary']): string {
  if (!s.launches) return 'No launches recorded for this wallet.';
  return [plural(s.launches, 'launch', 'launches'), `${s.danger.toLocaleString('en-US')} reached Danger`,
    `${s.stillTrading.toLocaleString('en-US')} still trading`].join(', ');
}

/** The ending counts worth a figure, in a fixed order; zero counts are kept so the row never changes shape. */
export const ENDED_ORDER: Exclude<Ended, 'still_trading'>[] = ['unsellable', 'collapsed', 'dev_dumped', 'survived', 'no_trades', 'pending'];
