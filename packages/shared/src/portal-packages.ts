// S13-05a: the portal customer's own packages (list, one package, timeline of done sessions).
// Pure zod, shared by the API and the customer web. Strict objects are the leak guard: no price,
// internal note, cancel reason, usage reason, actor, appointment id or other customer's data.
import { z } from 'zod';
import { CUSTOM_PACKAGE_ITEMS_MAX, PACKAGE_EXPIRING_SOON_DAYS } from './customer-package.ts';

export const PORTAL_PACKAGE_DISPLAY_STATUSES = [
  'active',
  'near_empty',
  'expired',
  'completed',
] as const;
export const PORTAL_PACKAGE_SESSION_SOURCES = ['auto', 'manual'] as const;

export const portalPackageItemSchema = z.strictObject({
  id: z.uuid(),
  serviceName: z.string(),
  // S31-03: null on a line of a time package (no session cap).
  sessionsIncluded: z.number().int().min(1).nullable(),
  used: z.number().int().min(0),
  remaining: z.number().int().min(0).nullable(),
});

export const portalPackageSchema = z.strictObject({
  id: z.uuid(),
  title: z.string(),
  displayStatus: z.enum(PORTAL_PACKAGE_DISPLAY_STATUSES),
  expiresOn: z.iso.date().nullable(),
  // S31-06: days before the last usable day (Vietnam date); null unless the package expires soon.
  daysLeft: z.number().int().min(0).max(PACKAGE_EXPIRING_SOON_DAYS).nullable(),
  branchName: z.string().nullable(),
  totalSessions: z.number().int().min(0).nullable(),
  usedSessions: z.number().int().min(0),
  remainingSessions: z.number().int().min(0).nullable(),
  nextSessionAt: z.iso.datetime().nullable(),
  items: z.array(portalPackageItemSchema).max(CUSTOM_PACKAGE_ITEMS_MAX),
});

export const portalPackageSummarySchema = z.strictObject({
  activeCount: z.number().int().min(0),
  usedSessions: z.number().int().min(0),
  totalSessions: z.number().int().min(0),
});

export const portalPackageListSchema = z.strictObject({
  summary: portalPackageSummarySchema,
  items: z.array(portalPackageSchema),
  nextCursor: z.string().nullable(),
});

export const portalPackageUpcomingSchema = z.strictObject({
  id: z.uuid(),
  startsAt: z.iso.datetime(),
  serviceName: z.string(),
  branchName: z.string(),
});

export const portalPackageDetailSchema = portalPackageSchema.extend({
  upcoming: z.array(portalPackageUpcomingSchema).max(10),
  reminderText: z.string().nullable(),
});

export const portalPackageSessionSchema = z.strictObject({
  id: z.uuid(),
  at: z.iso.datetime(),
  serviceName: z.string(),
  source: z.enum(PORTAL_PACKAGE_SESSION_SOURCES),
});

export const portalPackageSessionListSchema = z.strictObject({
  items: z.array(portalPackageSessionSchema),
  nextCursor: z.string().nullable(),
});

export const portalPackageListQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type PortalPackageItem = z.infer<typeof portalPackageItemSchema>;
export type PortalPackage = z.infer<typeof portalPackageSchema>;
export type PortalPackageSummary = z.infer<typeof portalPackageSummarySchema>;
export type PortalPackageList = z.infer<typeof portalPackageListSchema>;
export type PortalPackageUpcoming = z.infer<typeof portalPackageUpcomingSchema>;
export type PortalPackageDetail = z.infer<typeof portalPackageDetailSchema>;
export type PortalPackageSession = z.infer<typeof portalPackageSessionSchema>;
export type PortalPackageSessionList = z.infer<typeof portalPackageSessionListSchema>;
export type PortalPackageListQuery = z.infer<typeof portalPackageListQuerySchema>;
