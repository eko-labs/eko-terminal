import { z } from 'zod';
import { AddressSchema, UntrustedSchema } from '@eko/shared';

/** GET /v2/linked-devs/:address and GET /v2/coins/:address/linked-devs (apps/edge/src/features/linked_devs/linked.ts). */
const Level = z.enum(['clear', 'info', 'monitor', 'danger', 'pending']);
export const OutcomeSchema = z.enum(['rugged', 'honeypot', 'dumped', 'survived']);
export type Outcome = z.infer<typeof OutcomeSchema>;
export const TieSchema = z.enum(['same_funder', 'funded_this_dev', 'funded_by_this_dev']);
export type Tie = z.infer<typeof TieSchema>;
const count = z.number().int().nonnegative();
const iso = z.iso.datetime();
const Counts = z.object({ rugged: count, honeypot: count, dumped: count, survived: count, none: count });
export const LinkedCoinSchema = z.object({
  token: AddressSchema, name: UntrustedSchema, symbol: UntrustedSchema, launchpad: z.string(), launchedAt: iso,
  firstVerdict: Level.nullable(), verdict: Level.nullable(), outcome: OutcomeSchema.nullable(), outcomeHorizon: z.enum(['1h', '24h']).nullable(),
});
export const LinkedDevSchema = z.object({
  address: AddressSchema, ties: z.array(TieSchema).min(1), launches: count, outcomes: Counts, coins: z.array(LinkedCoinSchema), truncated: z.boolean(),
});
export const LinkedDevsSchema = z.object({
  dev: AddressSchema.nullable(), coin: AddressSchema.nullable(), available: z.boolean(),
  funding: z.object({ status: z.enum(['traced', 'none', 'hub', 'pending']), funder: AddressSchema.nullable(), fundedAt: iso.nullable(), queued: z.boolean() }),
  devIsHub: z.boolean(), devLaunches: count,
  linked: z.array(LinkedDevSchema), truncated: z.boolean(),
  summary: Counts.extend({ devs: count, coins: count }),
  coverage: z.object({ since: iso.nullable(), checkedAt: iso }),
});
export type LinkedDevs = z.infer<typeof LinkedDevsSchema>;
export type LinkedDev = z.infer<typeof LinkedDevSchema>;
export type LinkedCoin = z.infer<typeof LinkedCoinSchema>;

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const when = (iso: string | null) => iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—';
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "4 linked devs · 12 coins · 7 rugged or dumped" (and honeypots, when any). */
export function topLine(s: LinkedDevs['summary']): string {
  if (!s.devs) return 'No linked devs found';
  return [plural(s.devs, 'linked dev'), plural(s.coins, 'coin'), `${(s.rugged + s.dumped).toLocaleString('en-US')} rugged or dumped`,
    ...(s.honeypot ? [plural(s.honeypot, 'honeypot')] : [])].join(' · ');
}

export const TIE: Record<Tie, { label: string; detail: string }> = {
  same_funder: { label: 'Same funder', detail: 'The wallet that first paid this dev also first paid this deployer.' },
  funded_this_dev: { label: 'Funded this dev', detail: 'This deployer is the wallet that first paid this dev.' },
  funded_by_this_dev: { label: 'Funded by this dev', detail: 'This dev is the wallet that first paid this deployer.' },
};

/** What each outcome says, and what was measured to say it. */
export const OUTCOME: Record<Outcome | 'none', { label: string; detail: string; bad?: true }> = {
  rugged: { label: 'Rugged', detail: 'The price fell 90% or more from its peak while the deployer and its linked wallets sold.', bad: true },
  honeypot: { label: 'Honeypot', detail: 'A buy-then-sell check could not sell this coin.', bad: true },
  dumped: { label: 'Dumped', detail: 'In the first hour the deployer and its linked wallets sold over half of what they bought or held (at least 1% of supply).', bad: true },
  survived: { label: 'Survived 24 h', detail: 'None of the above was measured in its first 24 hours.' },
  none: { label: 'No outcome yet', detail: 'Outcomes are measured an hour and a day after launch; this one has none recorded.' },
};
export const outcomeOf = (c: Pick<LinkedCoin, 'outcome'>) => c.outcome ?? 'none';

/**
 * Plain notes on what the answer can and cannot say: no history kept, a funder not traced yet, a hub funder. A missing
 * link is never presented as a clean record.
 */
export function notes(d: LinkedDevs): string[] {
  if (!d.available) return ['Launch history is not kept on this server, so linked devs cannot be shown.'];
  if (!d.dev) return ["This coin's deployer is not known yet, so there is nothing to link."];
  const out: string[] = [];
  const f = d.funding;
  if (f.status === 'pending') out.push(`Who funded this dev has not been traced yet${f.queued ? '; a trace is queued' : ''}. Not traced is not the same as not linked.`);
  if (f.status === 'hub') out.push(d.linked.length
    ? 'Its funder is a hub (a bridge or exchange that paid many wallets), so other wallets that hub paid are not counted as linked.'
    : 'Its only funder is a hub (a bridge or exchange that paid many wallets), which ties no one together.');
  if (f.status === 'none') out.push('No incoming transfer funded this dev that EKO could trace (it may have bridged in).');
  if (d.devIsHub) out.push('This dev paid many wallets itself, like a hub, so the wallets it paid are not counted as linked.');
  if (!d.linked.length && f.status !== 'pending' && f.status !== 'hub') out.push('No linked deployer among the wallets EKO has traced so far. Deployers not traced yet cannot be linked, so this is not a clean record.');
  if (d.truncated) out.push(`Showing the ${d.linked.length.toLocaleString('en-US')} linked devs with the most bad endings.`);
  return out;
}
