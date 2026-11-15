import { z } from 'zod';
import { consentTextVersionSchema } from './customer-clinical.ts';

export const BOOKING_TEMPLATE_KEYS = ['received', 'confirmed', 'proposed', 'rejected'] as const;
export type BookingTemplateKey = (typeof BOOKING_TEMPLATE_KEYS)[number];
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
export type BookingTemplateError =
  | 'TEMPLATE_INVALID_CHARACTER'
  | 'TEMPLATE_EMPTY'
  | 'TEMPLATE_TOO_LONG'
  | 'TEMPLATE_VARIABLE_INVALID'
  | 'TEMPLATE_CONTAINS_PHONE'
  | 'TEMPLATE_RENDERED_TOO_LONG';
export function validateBookingTemplate(
  key: BookingTemplateKey,
  text: string,
): { ok: true } | { ok: false; code: BookingTemplateError } {
  const fail = (code: BookingTemplateError) => ({ ok: false as const, code });
  if (text.includes('\u0000')) return fail('TEMPLATE_INVALID_CHARACTER');
  if (!text.trim()) return fail('TEMPLATE_EMPTY');
  if (length(text) > BOOKING_TEMPLATE_MAX) return fail('TEMPLATE_TOO_LONG');
  let invalid = false;
  const remaining = text.replace(/\{([^{}]+)\}/g, (_, variable: string) => {
    if (!(BOOKING_TEMPLATE_ALLOWED[key] as readonly string[]).includes(variable)) invalid = true;
    return '';
  });
  if (invalid || /[{}]/.test(remaining)) return fail('TEMPLATE_VARIABLE_INVALID');
  // Remove invisible separators after compatibility normalization; inspect every phone window.
  const normalized = text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '');
  const runs = normalized.matchAll(/\+?\d(?:[\s.()–—_/\\,·|-]*\d)*/g);
  for (const [run] of runs) {
    const digits = run.replace(/\D/g, '');
    if (/(?:0\d{9}|84\d{9})/.test(digits) || (run.startsWith('+') && digits.length >= 8))
      return fail('TEMPLATE_CONTAINS_PHONE');
  }
  if (maxRenderedLength(text) > BOOKING_RENDERED_MAX) return fail('TEMPLATE_RENDERED_TOO_LONG');
  return { ok: true };
}
const templates = z.strictObject({
  received: z.string().nullable().optional(),
  confirmed: z.string().nullable().optional(),
  proposed: z.string().nullable().optional(),
  rejected: z.string().nullable().optional(),
});
export const tenantBookingPatchSchema = z
  .strictObject({
    publicEnabled: z.boolean().optional(),
    messageTemplates: templates.optional(),
    consentTextVersion: consentTextVersionSchema.nullable().optional(),
  })
  .refine(
    (body) =>
      body.publicEnabled !== undefined ||
      body.consentTextVersion !== undefined ||
      Object.values(body.messageTemplates ?? {}).some((value) => value !== undefined),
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
  const messageTemplates = {} as Record<BookingTemplateKey, { text: string; isDefault: boolean }>;
  for (const key of BOOKING_TEMPLATE_KEYS) {
    const text = stored[key];
    const valid = typeof text === 'string' && validateBookingTemplate(key, text).ok;
    messageTemplates[key] = {
      text: valid ? text : DEFAULT_BOOKING_TEMPLATES[key],
      isDefault: !valid,
    };
  }
  const consent = consentTextVersionSchema.safeParse(booking.consentTextVersion);
  return {
    publicEnabled: booking.publicEnabled === true,
    messageTemplates,
    consentTextVersion: consent.success ? consent.data : null,
  };
}
