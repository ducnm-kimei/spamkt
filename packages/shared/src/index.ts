// @spamkt/shared: types, zod schemas, the permission catalog and error codes shared by every app
// (architecture.md §3).
import { z } from 'zod';

/** A tenant id as withTenant accepts it (UUID); the API's config and data layer share this check. */
export const tenantIdSchema = z.uuid();

/** Timestamps are stored in UTC and displayed in this zone (CLAUDE.md invariant 10). */
export const DISPLAY_TIME_ZONE = 'Asia/Ho_Chi_Minh';

/** UI languages. Vietnamese is the default; the list is ready for i18n. */
export const SUPPORTED_LOCALES = ['vi'] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'vi';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

// Test doubles (FakeChannel) never go in this barrel; they get the `@spamkt/shared/testing` subpath.
export * from './messaging.ts';
export * from './errors.ts';
export * from './brand-color.ts';
export * from './brand-name.ts';
export * from './brand-info.ts';
export * from './api-contracts.ts';
export * from './auth.ts';
export * from './platform-auth.ts';
export * from './permissions.ts';
export * from './system-role-templates.ts';
export * from './rbac.ts';
export * from './role-escalation.ts';
export * from './me.ts';
export * from './queue.ts';
export * from './dev-push.ts';
export * from './push.ts';
export * from './sla.ts';
export * from './reports.ts';
export * from './dashboard.ts';
export * from './appointment-report.ts';
export * from './billing-report.ts';
export * from './session-management.ts';
export * from './credential-token.ts';
export * from './otp.ts';
export * from './staff.ts';
export * from './audit-logs.ts';
export * from './roles.ts';
export * from './platform-tenants.ts';
export * from './platform-tenant-events.ts';
export * from './zalo-streams.ts';
export * from './portal-code-message.ts';
export * from './channel-accounts.ts';
export * from './channel-health.ts';
export * from './platform-channel-health.ts';
export * from './inbox.ts';
export * from './quick-replies.ts';
export * from './chat-assignees.ts';
export * from './realtime.ts';
export * from './calls.ts';
export * from './media-fetch.ts';
export * from './zalo-avatar.ts';
export * from './zalo-display-name.ts';
export * from './customers.ts';
export * from './customer-match-import.ts';
export * from './customer-settings.ts';
export * from './customer-timeline.ts';
export * from './customer-outreach.ts';
export * from './customer-clinical.ts';
export * from './appointment-status.ts';
export * from './appointment-affected.ts';
export * from './booking-time.ts';
export * from './appointment-past-due.ts';
export * from './booking-auto-approve.ts';
export * from './booking-availability.ts';
export * from './booking-walk-in-now.ts';
export * from './shift-availability.ts';
export * from './own-schedule.ts';
export * from './shift-plan.ts';
export * from './booking-config.ts';
export * from './customer-billing.ts';
export * from './customer-balance.ts';
export * from './customer-package.ts';
export * from './customer-package-sale.ts';
export * from './service-package.ts';
export * from './voucher.ts';
export * from './booking-setup.ts';
export * from './inventory.ts';
export * from './inventory-import.ts';
export * from './inventory-alerts.ts';
export * from './shift-config.ts';
export * from './shift-requests.ts';
export * from './booking-templates.ts';
export * from './segment-filter.ts';
export * from './segment-sql.ts';
export * from './campaign-status.ts';
export * from './campaign-enrollment.ts';
export * from './campaign-template.ts';
export * from './appointment-reminder-plan.ts';
export * from './shift-report.ts';
export * from './phone-in-text.ts';
export * from './booking-link.ts';
export * from './public-booking.ts';
export * from './campaign-rules.ts';
export * from './send-limits.ts';
export * from './campaign-schedule.ts';
export * from './campaign-auto-pause.ts';
export * from './opt-out-keyword.ts';
export * from './campaign-settings.ts';
export * from './inventory-plan.ts';
export * from './customer-app-plan.ts';
export * from './portal.ts';
export * from './portal-palette.ts';
export * from './portal-public.ts';
export * from './portal-auth.ts';
export * from './customer-app-terms.ts';
export * from './portal-billing.ts';
export * from './portal-staff.ts';
export * from './portal-booking.ts';
export * from './portal-clinical.ts';
export * from './portal-packages.ts';
export * from './campaign-api.ts';
export * from './campaign-report.ts';
export * from './campaign-continuous.ts';
export * from './campaign-eligibility.ts';
export * from './blocked-contacts.ts';
