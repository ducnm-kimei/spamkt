// S3-16a; US-INB-14/15; brainstorm §3.1; CLAUDE.md invariants 1, 3, 8: per-tenant chat SLA threshold.
import { z } from 'zod';

export const SLA_MINUTES_MIN = 5;
export const SLA_MINUTES_MAX = 240;
export const SLA_MINUTES_DEFAULT = 15; // Q-06 safe proposal, not settled
export const slaMinutesSchema = z.int().min(SLA_MINUTES_MIN).max(SLA_MINUTES_MAX);

/** Minutes a customer may wait for a reply; null = SLA off; missing or malformed = the default. */
export function effectiveSlaMinutes(settings: unknown): number | null {
  const parsed = z
    .object({ inbox: z.object({ slaMinutes: slaMinutesSchema.nullable() }) })
    .safeParse(settings);
  return parsed.success ? parsed.data.inbox.slaMinutes : SLA_MINUTES_DEFAULT;
}
