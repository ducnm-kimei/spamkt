import { describe, expect, it } from 'vitest';
import {
  BOOKING_TEMPLATE_KEYS,
  BOOKING_TEMPLATE_VARIABLES,
  BOOKING_RENDERED_MAX,
  BOOKING_TEMPLATE_ALLOWED,
  DEFAULT_BOOKING_TEMPLATES,
  validateBookingTemplate,
  maxRenderedLength,
  effectiveBookingSettings,
  tenantBookingPatchSchema,
  renderBookingTemplate,
  formatAppointmentTime,
} from './booking-templates.ts';
import { REMINDER_KINDS } from './appointment-reminder-plan.ts';

const messageKeys = [...BOOKING_TEMPLATE_KEYS, ...REMINDER_KINDS] as const;

describe('booking templates', () => {
  it('keeps the four booking template keys used by the web editor', () => {
    expect(BOOKING_TEMPLATE_KEYS).toEqual(['received', 'confirmed', 'proposed', 'rejected']);
  });
  it.each(messageKeys)('renders the default %s template', (key) => {
    const vars = {
      ten_khach: 'Lan',
      dich_vu: 'Chăm sóc da',
      gio_hen: '09:30 18/11/2026',
      co_so: 'Cơ sở 1',
      link: 'https://spa.test/dat-lich/abc',
      ly_do: 'Khung giờ đã kín',
    };
    const rendered = renderBookingTemplate(key, DEFAULT_BOOKING_TEMPLATES[key], vars);
    expect(rendered).not.toMatch(/\{(?:ten_khach|dich_vu|gio_hen|co_so|link|ly_do)\}/);
    expect(rendered).toContain('Lan');
    expect(rendered).toContain('09:30 18/11/2026');
  });
  it('does not render a booking link in a reminder', () => {
    const vars = { ten_khach: 'Lan', gio_hen: '09:30', dich_vu: 'Massage', co_so: 'Spa' };
    const text = DEFAULT_BOOKING_TEMPLATES.reminder_24h;
    const rendered = renderBookingTemplate('reminder_24h', text, vars);
    const withLink = { ...vars, link: 'x' };
    expect(renderBookingTemplate('reminder_24h', text, withLink)).toBe(rendered);
    expect(renderBookingTemplate('reminder_24h', `${text} {link}`, withLink)).toBe(
      `${rendered} {link}`,
    );
  });
  it('bounds a template made of maximum-sized variables', () => {
    const template = '{ten_khach}'.repeat(90) + '{gio_hen}' + 'x';
    expect([...template]).toHaveLength(1000);
    const rendered = renderBookingTemplate('received', template, {
      ten_khach: '😀'.repeat(BOOKING_TEMPLATE_VARIABLES.ten_khach),
    });
    expect([...rendered]).toHaveLength(BOOKING_RENDERED_MAX);
  });
  it.each(Object.entries(BOOKING_TEMPLATE_VARIABLES))('cuts %s by code points', (variable, max) => {
    const key = variable === 'link' ? 'proposed' : variable === 'ly_do' ? 'rejected' : 'received';
    expect(renderBookingTemplate(key, `{${variable}}`, { [variable]: '😀'.repeat(max + 1) })).toBe(
      '😀'.repeat(max),
    );
  });
  it('preserves unknown and missing variables without recursively expanding values', () => {
    expect(
      renderBookingTemplate('received', '{foo} {co_so} {ten_khach}', {
        ten_khach: '{co_so}',
      }),
    ).toBe('{foo} {co_so} {co_so}');
  });
  it('masks phone numbers after rendering variable values', () => {
    expect(
      renderBookingTemplate('received', 'Chào {ten_khach}', { ten_khach: 'Lan 0912345678' }),
    ).not.toContain('0912345678');
  });
  it('preserves booking links while still masking phone variables', () => {
    const link = `/dat-lich/A123456789012${'B'.repeat(43 - 13)}`;
    const rendered = renderBookingTemplate('proposed', '{ten_khach} {link}', {
      ten_khach: 'Lan 0912345678',
      link,
    });
    expect(rendered).not.toContain('0912345678');
    expect(rendered).toContain('Lan ');
    expect(rendered.endsWith(link)).toBe(true);
  });
  it('preserves placeholders that are not allowed for the template key', () => {
    expect(renderBookingTemplate('received', 'Link {link}; lý do {ly_do}', {})).toBe(
      'Link {link}; lý do {ly_do}',
    );
    expect(renderBookingTemplate('rejected', 'Link {link}; lý do {ly_do}', { ly_do: 'Bận' })).toBe(
      'Link {link}; lý do Bận',
    );
  });
  it('formats appointment timestamps in Vietnam time, including a UTC date rollover', () => {
    expect(formatAppointmentTime('2026-11-17T18:30:00Z')).toBe('01:30 18/11/2026');
  });
  it.each(messageKeys)('%s accepts precisely its allowed variables', (key) => {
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
    ['reminder_2h', '{link}'],
    ['reminder_2h', '{ly_do}'],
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
  it('rejects phones in reminder templates', () => {
    expect(validateBookingTemplate('reminder_24h', 'gọi 0901234567')).toEqual({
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
      expect(effective.reminders).toEqual({ reminder_24h: true, reminder_2h: true });
      expect(Object.keys(effective.messageTemplates)).toEqual([...messageKeys]);
      for (const key of messageKeys)
        expect(effective.messageTemplates[key]).toEqual({
          text: DEFAULT_BOOKING_TEMPLATES[key],
          isDefault: true,
        });
    },
  );
  it.each([
    [{ reminder_2h: false }, false],
    [{ reminder_2h: 'false' }, true],
    [[], true],
  ])('reads only boolean false as a disabled reminder (%j)', (reminders, enabled) => {
    expect(effectiveBookingSettings({ booking: { reminders } }).reminders).toEqual({
      reminder_24h: true,
      reminder_2h: enabled,
    });
  });
  it.each([
    {},
    { messageTemplates: {} },
    { reminders: {} },
    { reminders: { reminder_1h: true } },
    { reminders: { reminder_2h: 'false' } },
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
  it('accepts disabling an individual reminder', () => {
    const body = { reminders: { reminder_2h: false } };
    expect(tenantBookingPatchSchema.parse(body)).toEqual(body);
  });
  it('defaults overlapPolicy to block and keeps staff_override only when exactly stored', () => {
    for (const settings of [
      undefined,
      {},
      { booking: { overlapPolicy: 'weird' } },
      { booking: { overlapPolicy: true } },
    ]) {
      expect(effectiveBookingSettings(settings).overlapPolicy).toBe('block');
    }
    expect(
      effectiveBookingSettings({ booking: { overlapPolicy: 'staff_override' } }).overlapPolicy,
    ).toBe('staff_override');
  });
  it('patch schema accepts only the two overlap policies, strictly', () => {
    for (const overlapPolicy of ['block', 'staff_override'])
      expect(tenantBookingPatchSchema.parse({ overlapPolicy })).toEqual({ overlapPolicy });
    for (const body of [
      { overlapPolicy: 'allow' },
      { overlapPolicy: true },
      { overlapPolicy: null },
      {},
      { overlapPolicy: 'block', unknown: 1 },
    ])
      expect(tenantBookingPatchSchema.safeParse(body).success).toBe(false);
  });
  it('defaults startMode to step and keeps exact only when exactly stored', () => {
    for (const settings of [
      undefined,
      {},
      { booking: null },
      { booking: { startMode: 'weird' } },
      { booking: { startMode: true } },
      { booking: { startMode: null } },
      { booking: { startMode: 'EXACT' } },
      { booking: { startMode: 'step' } },
    ]) {
      expect(effectiveBookingSettings(settings).startMode).toBe('step');
    }
    expect(effectiveBookingSettings({ booking: { startMode: 'exact' } }).startMode).toBe('exact');
  });
  it('patch schema accepts only the two start modes, strictly', () => {
    for (const startMode of ['step', 'exact'])
      expect(tenantBookingPatchSchema.parse({ startMode })).toEqual({ startMode });
    expect(tenantBookingPatchSchema.parse({ startMode: 'exact', overlapPolicy: 'block' })).toEqual({
      startMode: 'exact',
      overlapPolicy: 'block',
    });
    for (const body of [
      { startMode: 'any' },
      { startMode: true },
      { startMode: null },
      { startMode: '' },
      { startMode: 'Exact' },
      {},
      { startMode: 'step', unknown: 1 },
    ])
      expect(tenantBookingPatchSchema.safeParse(body).success).toBe(false);
  });
});
