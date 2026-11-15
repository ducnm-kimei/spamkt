import { describe, expect, it } from 'vitest';
import {
  BOOKING_TEMPLATE_KEYS,
  BOOKING_TEMPLATE_ALLOWED,
  DEFAULT_BOOKING_TEMPLATES,
  validateBookingTemplate,
  maxRenderedLength,
  effectiveBookingSettings,
  tenantBookingPatchSchema,
} from './booking-templates.ts';

describe('booking templates', () => {
  it.each(BOOKING_TEMPLATE_KEYS)('%s accepts precisely its allowed variables', (key) => {
    for (const variable of BOOKING_TEMPLATE_ALLOWED[key])
      expect(validateBookingTemplate(key, `{${variable}}`)).toEqual({ ok: true });
    expect(validateBookingTemplate(key, DEFAULT_BOOKING_TEMPLATES[key])).toEqual({ ok: true });
  });
  it.each([
    ['confirmed', '{link}'],
    ['received', '{ly_do}'],
    ['received', '{ten_khach'],
    ['received', '{{ten_khach}}'],
    ['received', '{TEN_KHACH}'],
    ['received', '{foo}'],
  ] as const)('rejects invalid %s variable %s', (key, text) => {
    expect(validateBookingTemplate(key, text)).toEqual({
      ok: false,
      code: 'TEMPLATE_VARIABLE_INVALID',
    });
  });
  it.each(['', '   ', '\u200b\u200c\u200d\u2060\ufeff', ' \u00ad '])(
    'rejects blank text',
    (text) => {
      expect(validateBookingTemplate('received', text)).toEqual({
        ok: false,
        code: 'TEMPLATE_EMPTY',
      });
    },
  );
  it.each(['a', '😀'])('counts code points for %s', (char) => {
    expect(validateBookingTemplate('received', char.repeat(1000))).toEqual({ ok: true });
    expect(validateBookingTemplate('received', char.repeat(1001))).toEqual({
      ok: false,
      code: 'TEMPLATE_TOO_LONG',
    });
  });
  it.each([
    '090\u00ad123\u00ad4567',
    '090\u2060123\u20604567',
    '090‑123‑4567',
    '090‐123‐4567',
    '090−123−4567',
    '090:123:4567',
    '090*123*4567',
    '90 123 4567',
    '٠٩٠١٢٣٤٥٦٧',
    'Hotline 0901234567 - 24/7',
    '0901234567, 2 chi nhánh',
    '028 3822 1234',
    '028 3822 1234 - 24/7',
    '090\u200b123\u200c45\u200d67\ufeff',
    '090/123/4567',
    '090_123_4567',
    '090–123–4567',
    '０９０１２３４５６７',
    '090—123—4567',
    '090\\123\\4567',
    '090,123·4567',
    '090|123|4567',
    '84901234567',
    '+12345678',
    '0901234567',
    '090 123 4567',
    '0901.234.567',
    '(090) 123-4567',
    '+84 90 123 4567',
    '+84901234567',
  ])('rejects phone %s', (text) => {
    expect(validateBookingTemplate('received', text)).toEqual({
      ok: false,
      code: 'TEMPLATE_CONTAINS_PHONE',
    });
  });
  it.each(['+10%', '500.000đ', 'Phòng 12', '15/11 lúc 09:30', '2 buổi', '1.200.000đ'])(
    'allows ordinary numbers %s',
    (text) => {
      expect(validateBookingTemplate('received', text)).toEqual({ ok: true });
    },
  );
  // fail-safe, templates use variables for date/price
  it.each([
    '16-11-2026 08:30',
    '08:30 16/11/2026',
    '01/12/2026 09:00',
    '+10.000.000đ',
    '1.000.000-2.000.000đ',
  ])('rejects phone-like date/price %s', (text) => {
    expect(validateBookingTemplate('received', text)).toEqual({
      ok: false,
      code: 'TEMPLATE_CONTAINS_PHONE',
    });
  });
  it.each(['Xin\u0000chào', '\ud800', '\udfff'])('rejects invalid JSONB text', (text) => {
    expect(validateBookingTemplate('received', text)).toEqual({
      ok: false,
      code: 'TEMPLATE_INVALID_CHARACTER',
    });
  });
  it('bounds worst case rendering, including the exact boundary', () => {
    expect(maxRenderedLength('😀 {ten_khach} {gio_hen}')).toBe(143);
    expect(validateBookingTemplate('proposed', '{link}'.repeat(12) + 'a'.repeat(160))).toEqual({
      ok: true,
    });
    expect(validateBookingTemplate('proposed', '{link}'.repeat(13))).toEqual({
      ok: false,
      code: 'TEMPLATE_RENDERED_TOO_LONG',
    });
  });
  it.each([undefined, {}, { booking: { publicEnabled: 'yes' } }])(
    'defaults malformed or absent settings',
    (settings) => {
      const effective = effectiveBookingSettings(settings);
      expect(effective.publicEnabled).toBe(false);
      expect(effective.consentTextVersion).toBeNull();
      for (const key of BOOKING_TEMPLATE_KEYS)
        expect(effective.messageTemplates[key]).toEqual({
          text: DEFAULT_BOOKING_TEMPLATES[key],
          isDefault: true,
        });
    },
  );
  it.each([
    {},
    { messageTemplates: {} },
    { unknown: true },
    { consentTextVersion: 'bad label' },
    { messageTemplates: { other: 'x' } },
  ])('rejects malformed patch', (body) => {
    expect(tenantBookingPatchSchema.safeParse(body).success).toBe(false);
  });
  it('accepts resets and valid consent labels', () => {
    expect(
      tenantBookingPatchSchema.safeParse({
        messageTemplates: { received: null },
        consentTextVersion: 'v1.0_2-a',
      }).success,
    ).toBe(true);
    expect(tenantBookingPatchSchema.safeParse({ consentTextVersion: null }).success).toBe(true);
    expect(
      effectiveBookingSettings({
        booking: {
          publicEnabled: true,
          messageTemplates: { received: 'Xin chào' },
          consentTextVersion: 'v1',
        },
      }),
    ).toMatchObject({
      publicEnabled: true,
      consentTextVersion: 'v1',
      messageTemplates: { received: { text: 'Xin chào', isDefault: false } },
    });
  });
});
