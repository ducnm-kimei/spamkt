// S2-12; US-CH-06/07; Q-24 (a); CLAUDE.md invariants 2, 7: scoped, bounded health views.
import { z } from 'zod';
import { sessionStateSchema, type SessionState } from './messaging.ts';

export const CHANNEL_DROP_WINDOW_MS = 86_400_000;
export const CHANNEL_PROBE_STALE_MS = 180_000;
export const CHANNEL_DEGRADED_AFTER_MS = 300_000;
export const CHANNEL_HEALTH_LIST_DEFAULT_LIMIT = 50;
export const CHANNEL_HEALTH_LIST_MAX_LIMIT = 100;
export const CHANNEL_AVAILABILITIES = ['ok', 'degraded'] as const;
export type ChannelAvailability = (typeof CHANNEL_AVAILABILITIES)[number];

const instant = (value: Date | string): number =>
  typeof value === 'string' ? Date.parse(value) : value.getTime();

export function isProbeUnconfirmed(
  row: { sessionState: SessionState; lastProbeAt: Date | string | null },
  asOf: Date,
): boolean {
  if (row.sessionState !== 'connected') return false;
  if (row.lastProbeAt === null) return true;
  const age = asOf.getTime() - instant(row.lastProbeAt);
  return !Number.isFinite(age) || age > CHANNEL_PROBE_STALE_MS;
}

export function channelAvailabilityOf(
  row: {
    sessionState: SessionState;
    statusChangedAt: Date | string;
    lastProbeAt: Date | string | null;
  },
  asOf: Date,
): ChannelAvailability {
  if (['qr_required', 'taken_over', 'blocked'].includes(row.sessionState)) return 'degraded';
  if (!Number.isFinite(asOf.getTime() - instant(row.statusChangedAt))) return 'degraded';
  const reference = row.sessionState === 'connected' ? row.lastProbeAt : row.statusChangedAt;
  if (reference === null) return 'degraded';
  const age = asOf.getTime() - instant(reference);
  return !Number.isFinite(age) || age > CHANNEL_DEGRADED_AFTER_MS ? 'degraded' : 'ok';
}

export const channelHealthQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(CHANNEL_HEALTH_LIST_MAX_LIMIT))
    .default(CHANNEL_HEALTH_LIST_DEFAULT_LIMIT),
});
const branchNameSchema = z.string().min(1);
export const channelHealthItemSchema = z.strictObject({
  id: z.uuid(),
  branchId: z.uuid(),
  branchName: branchNameSchema,
  displayName: z.string().min(1).max(200).nullable(),
  sessionState: sessionStateSchema,
  statusReason: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .nullable(),
  statusChangedAt: z.iso.datetime(),
  lastEventAt: z.iso.datetime().nullable(),
  lastProbeAt: z.iso.datetime().nullable(),
  lastConnectedAt: z.iso.datetime().nullable(),
  drops24h: z.number().int().min(0),
  unconfirmed: z.boolean(),
});
export const channelHealthListSchema = z.strictObject({
  items: z.array(channelHealthItemSchema).max(CHANNEL_HEALTH_LIST_MAX_LIMIT),
  nextCursor: z.uuid().nullable(),
  asOf: z.iso.datetime(),
});
export const channelStatusItemSchema = z.strictObject({
  channelAccountId: z.uuid(),
  branchId: z.uuid(),
  branchName: branchNameSchema,
  status: z.enum(CHANNEL_AVAILABILITIES),
});
export const channelStatusListSchema = z.strictObject({
  items: z.array(channelStatusItemSchema).max(CHANNEL_HEALTH_LIST_MAX_LIMIT),
  nextCursor: z.uuid().nullable(),
  asOf: z.iso.datetime(),
});
export type ChannelHealthQuery = z.input<typeof channelHealthQuerySchema>;
export type ChannelHealthItem = z.infer<typeof channelHealthItemSchema>;
export type ChannelHealthList = z.infer<typeof channelHealthListSchema>;
export type ChannelStatusItem = z.infer<typeof channelStatusItemSchema>;
export type ChannelStatusList = z.infer<typeof channelStatusListSchema>;
