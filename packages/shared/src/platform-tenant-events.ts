// Versioned outbox event contracts of platform tenant management (S1-16e). Closed payloads: ids,
// a canonical hostname, a status and timestamps; never a token, digest, key, contact or reason
// text. Consumers refuse an unknown type or version (as the job catalogue does).
import { z } from 'zod';
import { hostnameSchema, timestampSchema } from './platform-tenants.ts';
import { lowerUuid as uuid } from './staff.ts';

export const TENANT_DOMAINS_CHANGED = 'tenant_domains.changed';
export const TENANT_SUSPENDED = 'tenant.suspended';
export const TENANT_REACTIVATED = 'tenant.reactivated';

/** Routing directory change: every API instance drops its cached lookup for the hostname. */
const domainsChangedV1 = z.strictObject({
  tenantId: uuid,
  domainId: uuid,
  hostname: hostnameSchema,
  change: z.enum(['added', 'removed']),
  changedAt: timestampSchema,
});
/** Lifecycle change. `sessionCutoffAt`: sessions issued before it are void (set on suspension;
 * reactivation keeps it, so old sessions never revive). */
const lifecycleV1 = (status: 'suspended' | 'active') =>
  z.strictObject({
    tenantId: uuid,
    status: z.literal(status),
    sessionCutoffAt: timestampSchema,
    changedAt: timestampSchema,
  });

export const PLATFORM_TENANT_EVENTS = {
  [TENANT_DOMAINS_CHANGED]: { 1: domainsChangedV1 },
  [TENANT_SUSPENDED]: { 1: lifecycleV1('suspended') },
  [TENANT_REACTIVATED]: { 1: lifecycleV1('active') },
} as const;
export type PlatformTenantEventType = keyof typeof PLATFORM_TENANT_EVENTS;
export const PLATFORM_TENANT_EVENT_TYPES = Object.keys(PLATFORM_TENANT_EVENTS) as [
  PlatformTenantEventType,
  ...PlatformTenantEventType[],
];

/** The data schema of (type, version); undefined for a type or version this build does not know. */
export function platformTenantEventSchema(type: string, version: number): z.ZodType | undefined {
  if (!Object.hasOwn(PLATFORM_TENANT_EVENTS, type)) return undefined;
  const versions: Record<number, z.ZodType> =
    PLATFORM_TENANT_EVENTS[type as PlatformTenantEventType];
  return Object.hasOwn(versions, version) ? versions[version] : undefined;
}
