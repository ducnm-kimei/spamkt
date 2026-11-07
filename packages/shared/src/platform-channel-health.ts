// Super Admin channel health contracts (S2-18c; US-ADM-07; Q-25 (b); CLAUDE.md invariants 1
// (exception 3), 2, 7): GET /api/platform/channel-health and /tenants/:id. Read only. Strict on
// both sides: a response never carries a branch, Zalo name, Zalo id, phone, session or message.
// Counts and flags follow the tenant's own health view (channel-health.ts, S2-12).
import { z } from 'zod';
import {
  CHANNEL_HEALTH_LIST_DEFAULT_LIMIT,
  CHANNEL_HEALTH_LIST_MAX_LIMIT,
} from './channel-health.ts';
import { CHANNEL_KINDS, SESSION_STATES, sessionStateSchema } from './messaging.ts';
import {
  TENANT_NAME_MAX_LENGTH,
  TENANT_SEARCH_MAX_LENGTH,
  TENANT_STATUSES,
} from './platform-tenants.ts';

/** `unhealthy` (default): a tenant with an account not `connected` or connected but unconfirmed. */
export const PLATFORM_CHANNEL_HEALTH_FILTERS = [
  'unhealthy',
  'all',
  'unconfirmed',
  ...SESSION_STATES,
] as const;
export type PlatformChannelHealthFilter = (typeof PLATFORM_CHANNEL_HEALTH_FILTERS)[number];

const limitSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,8}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(CHANNEL_HEALTH_LIST_MAX_LIMIT))
  .default(CHANNEL_HEALTH_LIST_DEFAULT_LIMIT);

export const platformChannelHealthTenantQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export const platformChannelHealthQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: limitSchema,
  /** Name or slug contains this text. */
  q: z
    .string()
    .max(TENANT_SEARCH_MAX_LENGTH * 4)
    .transform((v) => v.normalize('NFKC').trim())
    .refine((v) => v.length > 0 && [...v].length <= TENANT_SEARCH_MAX_LENGTH)
    .optional(),
  filter: z.enum(PLATFORM_CHANNEL_HEALTH_FILTERS).default('unhealthy'),
});
export type PlatformChannelHealthQuery = z.infer<typeof platformChannelHealthQuerySchema>;
export type PlatformChannelHealthTenantQuery = z.infer<
  typeof platformChannelHealthTenantQuerySchema
>;

const count = z.int().min(0).max(2_147_483_647);
const instant = z.iso.datetime();
export const channelStateCountsSchema = z.strictObject(
  Object.fromEntries(SESSION_STATES.map((s) => [s, count])) as Record<
    (typeof SESSION_STATES)[number],
    typeof count
  >,
);
export const platformChannelHealthOverviewSchema = z.strictObject({
  total: count,
  byState: channelStateCountsSchema,
  drops24h: count,
  unconfirmed: count,
});
const directory = {
  name: z.string().max(TENANT_NAME_MAX_LENGTH * 4),
  slug: z.string().max(64),
  status: z.enum(TENANT_STATUSES),
};
export const platformChannelHealthTenantSchema = z.strictObject({
  tenantId: z.uuid(),
  ...directory,
  accounts: count,
  byState: channelStateCountsSchema,
  unconfirmed: count,
  drops24h: count,
  lastEventNewest: instant.nullable(),
  lastEventOldest: instant.nullable(),
});
export const platformChannelHealthListSchema = z.strictObject({
  asOf: instant,
  overview: platformChannelHealthOverviewSchema,
  items: z.array(platformChannelHealthTenantSchema).max(CHANNEL_HEALTH_LIST_MAX_LIMIT),
  nextCursor: z.uuid().nullable(),
});
export const platformChannelHealthAccountSchema = z.strictObject({
  channelAccountId: z.uuid(),
  kind: z.enum(CHANNEL_KINDS),
  sessionState: sessionStateSchema,
  statusReason: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .nullable(),
  closeCode: z.int().min(1000).max(4999).nullable(),
  statusChangedAt: instant,
  lastEventAt: instant.nullable(),
  lastProbeAt: instant.nullable(),
  unconfirmed: z.boolean(),
  drops24h: count,
});
export const platformChannelHealthTenantDetailSchema = z.strictObject({
  asOf: instant,
  tenant: z.strictObject({ id: z.uuid(), ...directory }),
  items: z.array(platformChannelHealthAccountSchema).max(CHANNEL_HEALTH_LIST_MAX_LIMIT),
  nextCursor: z.uuid().nullable(),
});
export type ChannelStateCounts = z.infer<typeof channelStateCountsSchema>;
export type PlatformChannelHealthOverview = z.infer<typeof platformChannelHealthOverviewSchema>;
export type PlatformChannelHealthTenant = z.infer<typeof platformChannelHealthTenantSchema>;
export type PlatformChannelHealthList = z.infer<typeof platformChannelHealthListSchema>;
export type PlatformChannelHealthAccount = z.infer<typeof platformChannelHealthAccountSchema>;
export type PlatformChannelHealthTenantDetail = z.infer<
  typeof platformChannelHealthTenantDetailSchema
>;
