import { z } from 'zod';
import { maskPhonesInText } from './inbox.ts';
import { isWellFormedText } from './auth.ts';
import { containsPhoneInText } from './phone-in-text.ts';
import { consentTextVersionSchema } from './customer-clinical.ts';
import { REMINDER_KINDS, type ReminderKind } from './appointment-reminder-plan.ts';
import {
  OVERLAP_POLICIES,
  START_MODES,
  type OverlapPolicy,
  type StartMode,
} from './booking-availability.ts';

export const BOOKING_TEMPLATE_KEYS = ['received', 'confirmed', 'proposed', 'rejected'] as const;
export type BookingTemplateKey = (typeof BOOKING_TEMPLATE_KEYS)[number];
export const BOOKING_MESSAGE_KEYS = [...BOOKING_TEMPLATE_KEYS, ...REMINDER_KINDS] as const;
export type BookingMessageKey = (typeof BOOKING_MESSAGE_KEYS)[number];
export const BOOKING_TEMPLATE_VARIABLES = {
  ten_khach: 100,
  dich_vu: 120,
  gio_hen: 40,
  co_so: 120,
  link: 320,
  ly_do: 200,
} as const;
const common = ['ten_khach', 'dich_vu', 'gio_hen', 'co_so'] as const;
export const BOOKING_TEMPLATE_ALLOWED = {
  received: common,
  confirmed: common,
  proposed: [...common, 'link'],
  rejected: [...common, 'ly_do'],
  reminder_24h: common,
  reminder_2h: common,
} as const;
export const BOOKING_TEMPLATE_MAX = 1000;
export const BOOKING_RENDERED_MAX = 4000;
export const DEFAULT_BOOKING_TEMPLATES = {
  received:
    'Chào {ten_khach}, {co_so} đã nhận yêu cầu đặt {dich_vu} lúc {gio_hen}. Spa sẽ xác nhận sớm.',
  confirmed:
    'Chào {ten_khach}, {co_so} đã xác nhận lịch {dich_vu} lúc {gio_hen}. Hẹn gặp quý khách!',
  proposed:
    'Chào {ten_khach}, {co_so} đề xuất lịch {dich_vu} lúc {gio_hen}. Quý khách vui lòng xác nhận tại {link}.',
  rejected:
    'Chào {ten_khach}, {co_so} rất tiếc chưa thể nhận lịch {dich_vu} lúc {gio_hen}: {ly_do}. Mong quý khách thông cảm.',
  reminder_24h:
    'Chào {ten_khach}, {co_so} xin nhắc lịch {dich_vu} của quý khách lúc {gio_hen}. Hẹn gặp quý khách!',
  reminder_2h:
    'Chào {ten_khach}, lịch {dich_vu} của quý khách tại {co_so} sẽ bắt đầu lúc {gio_hen}. Hẹn gặp quý khách!',
} as const;
const length = (text: string) => [...text].length;
type Variable = keyof typeof BOOKING_TEMPLATE_VARIABLES;
export function maxRenderedLength(text: string): number {
  return length(
    text.replace(/\{([^{}]+)\}/g, (token, variable: string) =>
      variable in BOOKING_TEMPLATE_VARIABLES && Object.hasOwn(BOOKING_TEMPLATE_VARIABLES, variable)
        ? 'x'.repeat(BOOKING_TEMPLATE_VARIABLES[variable as Variable])
        : token,
    ),
  );
}
/** Render only the variables allowed by this template, using Unicode code-point bounds. */
export function renderBookingTemplate(
  key: BookingMessageKey,
  text: string,
  vars: Partial<Record<Variable, string>>,
): string {
  const parts: string[] = [];
  let offset = 0;
  for (const match of text.matchAll(/\{([^{}]+)\}/g)) {
    parts.push(maskPhonesInText(text.slice(offset, match.index)));
    const [token, variable] = match;
    const allowed = (BOOKING_TEMPLATE_ALLOWED[key] as readonly string[]).includes(variable!);
    const value = allowed ? vars[variable as Variable] : undefined;
    if (value === undefined) parts.push(maskPhonesInText(token));
    else {
      const cut = [...value].slice(0, BOOKING_TEMPLATE_VARIABLES[variable as Variable]).join('');
      parts.push(variable === 'link' ? cut : maskPhonesInText(cut));
    }
    offset = match.index + token.length;
  }
  parts.push(maskPhonesInText(text.slice(offset)));
  return [...parts.join('')].slice(0, BOOKING_RENDERED_MAX).join('');
}

const appointmentTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
export function formatAppointmentTime(iso: string): string {
  const parts = appointmentTimeFormatter.formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return `${part('hour')}:${part('minute')} ${part('day')}/${part('month')}/${part('year')}`;
}

export type BookingTemplateError =
  | 'TEMPLATE_INVALID_CHARACTER'
  | 'TEMPLATE_EMPTY'
  | 'TEMPLATE_TOO_LONG'
  | 'TEMPLATE_VARIABLE_INVALID'
  | 'TEMPLATE_CONTAINS_PHONE'
  | 'TEMPLATE_RENDERED_TOO_LONG';
export function validateBookingTemplate(
  key: BookingMessageKey,
  text: string,
): { ok: true } | { ok: false; code: BookingTemplateError } {
  const fail = (code: BookingTemplateError) => ({ ok: false as const, code });
  if (text.includes('\u0000') || !isWellFormedText(text)) return fail('TEMPLATE_INVALID_CHARACTER');
  if (!text.replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '').trim()) return fail('TEMPLATE_EMPTY');
  if (length(text) > BOOKING_TEMPLATE_MAX) return fail('TEMPLATE_TOO_LONG');
  let invalid = false;
  const remaining = text.replace(/\{([^{}]+)\}/g, (_, variable: string) => {
    if (!(BOOKING_TEMPLATE_ALLOWED[key] as readonly string[]).includes(variable)) invalid = true;
    return '';
  });
  if (invalid || /[{}]/.test(remaining)) return fail('TEMPLATE_VARIABLE_INVALID');
  if (containsPhoneInText(remaining)) return fail('TEMPLATE_CONTAINS_PHONE');
  if (maxRenderedLength(text) > BOOKING_RENDERED_MAX) return fail('TEMPLATE_RENDERED_TOO_LONG');
  return { ok: true };
}
const templates = z.strictObject({
  received: z.string().nullable().optional(),
  confirmed: z.string().nullable().optional(),
  proposed: z.string().nullable().optional(),
  rejected: z.string().nullable().optional(),
  reminder_24h: z.string().nullable().optional(),
  reminder_2h: z.string().nullable().optional(),
});
export const tenantBookingPatchSchema = z
  .strictObject({
    publicEnabled: z.boolean().optional(),
    messageTemplates: templates.optional(),
    reminders: z
      .strictObject({
        reminder_24h: z.boolean().optional(),
        reminder_2h: z.boolean().optional(),
      })
      .optional(),
    consentTextVersion: consentTextVersionSchema.nullable().optional(),
    overlapPolicy: z.enum(OVERLAP_POLICIES).optional(),
    startMode: z.enum(START_MODES).optional(),
  })
  .refine(
    (body) =>
      body.publicEnabled !== undefined ||
      body.overlapPolicy !== undefined ||
      body.startMode !== undefined ||
      body.consentTextVersion !== undefined ||
      Object.values(body.messageTemplates ?? {}).some((value) => value !== undefined) ||
      Object.values(body.reminders ?? {}).some((value) => value !== undefined),
    'one field required',
  );
export type TenantBookingPatch = z.infer<typeof tenantBookingPatchSchema>;
export const bookingSettingsObject = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export function effectiveBookingSettings(settings: unknown) {
  const booking = bookingSettingsObject(bookingSettingsObject(settings).booking);
  const stored = bookingSettingsObject(booking.messageTemplates);
  const messageTemplates = {} as Record<BookingMessageKey, { text: string; isDefault: boolean }>;
  for (const key of BOOKING_MESSAGE_KEYS) {
    const text = stored[key];
    const valid = typeof text === 'string' && validateBookingTemplate(key, text).ok;
    messageTemplates[key] = {
      text: valid ? text : DEFAULT_BOOKING_TEMPLATES[key],
      isDefault: !valid,
    };
  }
  const storedReminders = bookingSettingsObject(booking.reminders);
  const reminders: Record<ReminderKind, boolean> = {
    reminder_24h: storedReminders.reminder_24h !== false,
    reminder_2h: storedReminders.reminder_2h !== false,
  };
  const consent = consentTextVersionSchema.safeParse(booking.consentTextVersion);
  return {
    publicEnabled: booking.publicEnabled === true,
    messageTemplates,
    reminders,
    consentTextVersion: consent.success ? consent.data : null,
    overlapPolicy: (booking.overlapPolicy === 'staff_override'
      ? 'staff_override'
      : 'block') as OverlapPolicy,
    startMode: (booking.startMode === 'exact' ? 'exact' : 'step') as StartMode,
  };
}
