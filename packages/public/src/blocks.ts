import { z } from 'zod';

/**
 * Why a team was blocked. The sentence a team sees comes from this list, never from free text,
 * so what an operator types stays with the operator.
 */
export const BLOCK_REASONS = [
  'multiple_personal_teams',
  'crypto_mining',
  'free_tier_abuse',
  'resource_abuse',
  'terms_violation',
  'network_flood',
  'network_scan',
  'other',
] as const;
export const BlockReason = z.enum(BLOCK_REASONS);
export type BlockReason = z.infer<typeof BlockReason>;

/** The short name of each reason, as a team and an operator read it. */
export const BLOCK_REASON_LABELS: Record<BlockReason, string> = {
  multiple_personal_teams: 'Multiple accounts',
  crypto_mining: 'Crypto mining',
  free_tier_abuse: 'Free tier abuse',
  resource_abuse: 'Resource abuse',
  terms_violation: 'Terms violation',
  network_flood: 'Network flood',
  network_scan: 'Network scan',
  other: 'Other',
};

/** What a member of a blocked team reads, in the API's `team_blocked` error and on sign-in. */
export function blockedMessage(reason: BlockReason, contact: string): string {
  const why = reason === 'other' ? '' : `: ${BLOCK_REASON_LABELS[reason]}`;
  return `Your team has been blocked${why}. Contact us at ${contact} if you think this is an error.`;
}

/** What a member of a suspended team reads, in the API's `team_suspended` error and on `/v1/me`. */
export function suspendedMessage(reason: BlockReason, contact: string): string {
  const why = reason === 'other' ? '' : `: ${BLOCK_REASON_LABELS[reason]}`;
  return `Your team has been suspended${why}. Contact us at ${contact}.`;
}

/** A blocked team, as `GET /v1/me` describes it; null when the team is not blocked. */
export const TeamBlock = z.object({
  at: z.string().datetime(),
  reason: BlockReason,
  message: z.string(),
});
export type TeamBlock = z.infer<typeof TeamBlock>;

/** A suspended team, as `GET /v1/me` describes it; null when the team is not suspended. */
export const TeamSuspension = TeamBlock;
export type TeamSuspension = z.infer<typeof TeamSuspension>;
