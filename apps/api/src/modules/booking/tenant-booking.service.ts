import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import * as access from './booking-access.js';
import * as repo from './tenant-booking.repository.js';

type Actor = { tenantId: string; userId: string };
type ReminderChanges = Partial<Record<shared.ReminderKind, boolean>>;
@Injectable()
export class TenantBookingService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  get(actor: Actor) {
    return withTenant(actor.tenantId, async (tx) => {
      access.requireAny(await access.effectiveOf(tx, actor.userId), ['booking.settings']);
      const row = await repo.findTenantProfile(tx, actor.tenantId);
      if (!row) throw new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
      return shared.effectiveBookingSettings(row.settings);
    });
  }
  patch(actor: Actor, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      access.requireAllScope(await access.effectiveOf(tx, actor.userId), 'booking.settings');
      const parsed = shared.tenantBookingPatchSchema.safeParse(raw);
      if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const body = parsed.data;
      for (const key of shared.BOOKING_MESSAGE_KEYS) {
        const text = body.messageTemplates?.[key];
        if (typeof text !== 'string') continue;
        const result = shared.validateBookingTemplate(key, text);
        if (!result.ok) throw new AppException(400, result.code, key);
      }
      const row = await repo.lockTenantProfile(tx, actor.tenantId);
      if (!row) throw new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
      const settings = shared.bookingSettingsObject(row.settings);
      const booking = { ...shared.bookingSettingsObject(settings.booking) };
      const was = shared.effectiveBookingSettings(settings);
      const before: ReminderChanges & { publicEnabled?: boolean; consentTextVersion?: string } = {};
      const after: ReminderChanges & {
        publicEnabled?: boolean;
        consentTextVersion?: string | null;
        templateKeys?: shared.BookingMessageKey[];
        settingKeys: string[];
      } = { settingKeys: [] };
      if (body.publicEnabled !== undefined && body.publicEnabled !== was.publicEnabled) {
        booking.publicEnabled = body.publicEnabled;
        before.publicEnabled = was.publicEnabled;
        after.publicEnabled = body.publicEnabled;
        after.settingKeys.push('booking_public_enabled');
      }
      if (
        body.consentTextVersion !== undefined &&
        body.consentTextVersion !== was.consentTextVersion
      ) {
        booking.consentTextVersion = body.consentTextVersion;
        if (was.consentTextVersion !== null) before.consentTextVersion = was.consentTextVersion;
        after.consentTextVersion = body.consentTextVersion;
        after.settingKeys.push('booking_consent_text_version');
      }
      if (body.overlapPolicy !== undefined && body.overlapPolicy !== was.overlapPolicy) {
        booking.overlapPolicy = body.overlapPolicy;
        after.settingKeys.push('booking_overlap_policy');
      }
      if (body.startMode !== undefined && body.startMode !== was.startMode) {
        booking.startMode = body.startMode;
        after.settingKeys.push('booking_start_mode');
      }
      const reminders = { ...shared.bookingSettingsObject(booking.reminders) };
      for (const kind of shared.REMINDER_KINDS) {
        const enabled = body.reminders?.[kind];
        if (enabled === undefined || enabled === was.reminders[kind]) continue;
        reminders[kind] = enabled;
        before[kind] = was.reminders[kind];
        after[kind] = enabled;
        after.settingKeys.push(`booking_${kind}`);
      }
      if (shared.REMINDER_KINDS.some((kind) => after[kind] !== undefined)) {
        booking.reminders = reminders;
      }
      const templates = { ...shared.bookingSettingsObject(booking.messageTemplates) };
      const changed: shared.BookingMessageKey[] = [];
      for (const key of shared.BOOKING_MESSAGE_KEYS) {
        const text = body.messageTemplates?.[key];
        if (
          text === undefined ||
          (text === null ? !Object.hasOwn(templates, key) : templates[key] === text)
        )
          continue;
        if (text === null) delete templates[key];
        else templates[key] = text;
        changed.push(key);
      }
      if (changed.length) {
        booking.messageTemplates = templates;
        after.templateKeys = changed;
        after.settingKeys.push('booking_message_templates');
      }
      const effective = shared.effectiveBookingSettings({ ...settings, booking });
      if (effective.publicEnabled && effective.consentTextVersion === null)
        throw new AppException(400, shared.BOOKING_CONFIG_ERROR_CODES.CONSENT_VERSION_REQUIRED);
      if (after.settingKeys.length) {
        await repo.saveBookingSettings(tx, actor.tenantId, settings, booking);
        await this.audit.record(tx, {
          action: 'tenant.settings_changed',
          actor: { kind: 'user', id: actor.userId },
          objectId: actor.tenantId,
          ...(Object.keys(before).length ? { before } : {}),
          after,
          ...(context === undefined ? {} : { context }),
        });
      }
      return effective;
    });
  }
}
