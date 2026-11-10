// S3-10c (brainstorm §3 items 8-10): tag and custom field contracts, and the pure check of custom
// field values. A rejected value or key never appears in the result.
import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_FIELD_MAX,
  CUSTOMER_FIELD_NUMBER_ABS_MAX,
  CUSTOMER_FIELD_OPTIONS_MAX,
  CUSTOMER_FIELD_TEXT_MAX,
  CUSTOMER_FIELD_TYPES,
  CUSTOMER_SETTINGS_ERROR_CODES,
  CUSTOMER_TAG_MAX,
  createCustomerFieldBodySchema,
  createCustomerTagBodySchema,
  customerTagDefSchema,
  customFieldValuesSchema,
  updateCustomerFieldBodySchema,
  updateCustomerTagBodySchema,
  validateCustomFieldValues,
} from './customer-settings.ts';

type Def = Parameters<typeof validateCustomFieldValues>[0][number];
const DEFS: Def[] = [
  { key: 'note', type: 'text', options: null, archived: false },
  { key: 'visits', type: 'number', options: null, archived: false },
  { key: 'first_visit', type: 'date', options: null, archived: false },
  { key: 'skin_type', type: 'select', options: ['Dầu', 'Khô'], archived: false },
  { key: 'vip', type: 'boolean', options: null, archived: false },
  { key: 'old_field', type: 'text', options: null, archived: true },
];
const FAIL = '{"ok":false}';
const check = (input: Record<string, unknown>) => validateCustomFieldValues(DEFS, input);
function expectFail(input: Record<string, unknown>) {
  const result = check(input);
  expect(JSON.stringify(result)).toBe(FAIL);
}
function expectSet(key: string, value: unknown, stored: unknown) {
  expect(check({ [key]: value })).toEqual({ ok: true, set: { [key]: stored }, unset: [] });
}

describe('customer settings constants', () => {
  it('pins the limits, types and error codes', () => {
    expect(CUSTOMER_TAG_MAX).toBe(100);
    expect(CUSTOMER_FIELD_MAX).toBe(30);
    expect(CUSTOMER_FIELD_TYPES).toEqual(['text', 'number', 'date', 'select', 'boolean']);
    expect(CUSTOMER_FIELD_TEXT_MAX).toBe(500);
    expect(CUSTOMER_FIELD_OPTIONS_MAX).toBe(50);
    expect(CUSTOMER_FIELD_NUMBER_ABS_MAX).toBe(1e12);
    expect(CUSTOMER_SETTINGS_ERROR_CODES).toEqual({
      TAG_LIMIT_REACHED: 'TAG_LIMIT_REACHED',
      TAG_NAME_TAKEN: 'TAG_NAME_TAKEN',
      TAG_ARCHIVED: 'TAG_ARCHIVED',
      FIELD_LIMIT_REACHED: 'FIELD_LIMIT_REACHED',
      FIELD_KEY_TAKEN: 'FIELD_KEY_TAKEN',
      CUSTOM_FIELD_INVALID: 'CUSTOM_FIELD_INVALID',
      VERSION_CONFLICT: 'VERSION_CONFLICT',
    });
  });
});

describe('validateCustomFieldValues: text', () => {
  it.each([
    ['  a ', 'a'],
    ['x'.repeat(500), 'x'.repeat(500)],
    ['😀'.repeat(500), '😀'.repeat(500)],
  ])('accepts %j', (value, stored) => expectSet('note', value, stored));
  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['501 code points', 'x'.repeat(501)],
    ['501 emoji', '😀'.repeat(501)],
    ['a NUL', 'a\u0000b'],
    ['a lone lead surrogate', 'a\ud800'],
    ['a lone trail surrogate', '\udc00a'],
    ['a number', 5],
    ['a boolean', true],
  ])('rejects %s', (_name, value) => expectFail({ note: value }));
});

describe('validateCustomFieldValues: number', () => {
  it.each([0, -1e12, 1e12, 3.5])('accepts %d', (value) => expectSet('visits', value, value));
  it.each([
    ['1e12 + 1', 1e12 + 1],
    ['-1e12 - 1', -1e12 - 1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a numeric string', '5'],
  ])('rejects %s', (_name, value) => expectFail({ visits: value }));
});

describe('validateCustomFieldValues: date', () => {
  it.each(['2026-02-28', '2024-02-29', '1900-01-01', '2100-12-31'])('accepts %s', (value) =>
    expectSet('first_visit', value, value),
  );
  it.each([
    '2026-02-30',
    '2026-02-29',
    '2026-2-3',
    '1899-12-31',
    '2101-01-01',
    '2026-02-28T00:00:00Z',
    '2026-13-01',
    '',
  ])('rejects %j', (value) => expectFail({ first_visit: value }));
  it('rejects a non-string', () => expectFail({ first_visit: 20260228 }));
});

describe('validateCustomFieldValues: select and boolean', () => {
  it('accepts an option', () => expectSet('skin_type', 'Dầu', 'Dầu'));
  it.each(['dầu', 'DẦU', 'Hỗn hợp', ''])('rejects %j (case-sensitive)', (value) =>
    expectFail({ skin_type: value }),
  );
  it('accepts true and false', () => {
    expectSet('vip', true, true);
    expectSet('vip', false, false);
  });
  it.each(['true', 1, 0, 'false'])('rejects %j', (value) => expectFail({ vip: value }));
});

describe('validateCustomFieldValues: keys', () => {
  it('null unsets a key; several keys are checked together', () => {
    expect(check({ note: null, visits: 2, vip: true })).toEqual({
      ok: true,
      set: { visits: 2, vip: true },
      unset: ['note'],
    });
  });
  it('accepts an empty object', () => {
    expect(check({})).toEqual({ ok: true, set: {}, unset: [] });
  });
  it.each([
    ['a key without definition', { unknown_key: 'x' }],
    ['an archived definition', { old_field: 'x' }],
    ['an archived definition, even null', { old_field: null }],
    ['one bad key among good ones', { note: 'ok', visits: 'many' }],
    ['a prototype key', JSON.parse('{"__proto__": "x"}') as Record<string, unknown>],
  ])('rejects %s', (_name, input) => expectFail(input));
  it('rejects more than 30 keys, even when each has a definition', () => {
    const defs: Def[] = Array.from({ length: 31 }, (_, i) => ({
      key: `k_${i}`,
      type: 'boolean',
      options: null,
      archived: false,
    }));
    const input = Object.fromEntries(defs.map((d) => [d.key, true]));
    expect(JSON.stringify(validateCustomFieldValues(defs, input))).toBe(FAIL);
    const thirty = Object.fromEntries(defs.slice(0, 30).map((d) => [d.key, true]));
    expect(validateCustomFieldValues(defs, thirty).ok).toBe(true);
  });
  it('never echoes a rejected value or key', () => {
    const marker = 'SECRET-0912345678';
    const result = check({ [`x_${'a'.repeat(5)}`]: marker, visits: marker });
    expect(JSON.stringify(result)).toBe(FAIL);
  });
});

describe('customFieldValuesSchema', () => {
  it('accepts scalar values and null under well-formed keys', () => {
    const input = { note: 'a', nn: 1, bb: true, x_1: null };
    expect(customFieldValuesSchema.safeParse(input).success).toBe(true);
  });
  it.each([
    ['an uppercase key', { Note: 'a' }],
    ['a one letter key', { n: 1 }],
    ['an object value', { note: { a: 1 } }],
    ['an array value', { note: ['a'] }],
    ['31 keys', Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k_${i}`, true]))],
  ])('rejects %s', (_name, input) => {
    expect(customFieldValuesSchema.safeParse(input).success).toBe(false);
  });
});

describe('tag bodies', () => {
  it('trims the name and checks the color', () => {
    expect(createCustomerTagBodySchema.parse({ name: '  VIP ', color: 'rose' })).toEqual({
      name: 'VIP',
      color: 'rose',
    });
    expect(createCustomerTagBodySchema.parse({ name: '😀'.repeat(40), color: 'sky' }).name).toBe(
      '😀'.repeat(40),
    );
  });
  it('the response schema counts code points like the body (40 emoji)', () => {
    const tag = {
      id: '0190a5c4-0000-7000-8000-000000000001',
      name: '😀'.repeat(40),
      color: 'rose',
      archived: false,
      updatedAt: '2026-11-10T00:00:00.000Z',
    };
    expect(customerTagDefSchema.safeParse(tag).success).toBe(true);
    expect(customerTagDefSchema.safeParse({ ...tag, name: '😀'.repeat(41) }).success).toBe(false);
  });
  it.each([
    ['a blank name', { name: '   ', color: 'rose' }],
    ['41 code points', { name: 'x'.repeat(41), color: 'rose' }],
    ['a NUL', { name: 'a\u0000', color: 'rose' }],
    ['a lone surrogate', { name: 'a\ud800', color: 'rose' }],
    ['an unknown color', { name: 'VIP', color: 'pink' }],
    ['no color', { name: 'VIP' }],
    ['an extra field', { name: 'VIP', color: 'rose', archived: false }],
  ])('create rejects %s', (_name, body) => {
    expect(createCustomerTagBodySchema.safeParse(body).success).toBe(false);
  });
  it('update needs at least one known field', () => {
    expect(updateCustomerTagBodySchema.safeParse({ archived: true }).success).toBe(true);
    expect(updateCustomerTagBodySchema.safeParse({ name: ' Moi ' }).data).toEqual({ name: 'Moi' });
    expect(updateCustomerTagBodySchema.safeParse({}).success).toBe(false);
    expect(updateCustomerTagBodySchema.safeParse({ id: 'x', archived: true }).success).toBe(false);
    expect(updateCustomerTagBodySchema.safeParse({ archived: 'yes' }).success).toBe(false);
  });
});

describe('field bodies', () => {
  const base = { key: 'skin_type', label: 'Loại da', type: 'text' };
  it('accepts a text field and a select field with options', () => {
    expect(createCustomerFieldBodySchema.safeParse(base).success).toBe(true);
    const select = createCustomerFieldBodySchema.parse({
      ...base,
      type: 'select',
      options: [' Dầu ', 'Khô'],
      sortOrder: 10,
    });
    expect(select.options).toEqual(['Dầu', 'Khô']);
    expect(select.sortOrder).toBe(10);
  });
  it.each([
    ['options for a text field', { ...base, options: ['a'] }],
    ['a select without options', { ...base, type: 'select' }],
    ['a select with no option', { ...base, type: 'select', options: [] }],
    ['a duplicate option', { ...base, type: 'select', options: ['a', ' a'] }],
    [
      '51 options',
      { ...base, type: 'select', options: Array.from({ length: 51 }, (_, i) => `o${i}`) },
    ],
    ['a blank option', { ...base, type: 'select', options: ['a', ' '] }],
    ['a 61 code point option', { ...base, type: 'select', options: ['x'.repeat(61)] }],
    ["key 'Ab'", { ...base, key: 'Ab' }],
    ["key 'a'", { ...base, key: 'a' }],
    ['a 41 character key', { ...base, key: `a${'b'.repeat(40)}` }],
    ['a blank label', { ...base, label: '  ' }],
    ['a 61 code point label', { ...base, label: 'x'.repeat(61) }],
    ['an unknown type', { ...base, type: 'phone' }],
    ['sortOrder 1001', { ...base, sortOrder: 1001 }],
    ['sortOrder 1.5', { ...base, sortOrder: 1.5 }],
    ['an extra field', { ...base, archived: false }],
  ])('create rejects %s', (_name, body) => {
    expect(createCustomerFieldBodySchema.safeParse(body).success).toBe(false);
  });
  it('accepts a 40 character key', () => {
    expect(
      createCustomerFieldBodySchema.safeParse({ ...base, key: `a${'b'.repeat(39)}` }).success,
    ).toBe(true);
  });
  it('update: version plus at least one field; key and type never change', () => {
    expect(updateCustomerFieldBodySchema.safeParse({ version: 1, label: 'Moi' }).success).toBe(
      true,
    );
    expect(updateCustomerFieldBodySchema.safeParse({ version: 1, archived: true }).success).toBe(
      true,
    );
    expect(
      updateCustomerFieldBodySchema.safeParse({ version: 1, options: ['a', 'b'] }).success,
    ).toBe(true);
    for (const body of [
      { version: 1 },
      { label: 'x' },
      { version: 0, label: 'x' },
      { version: 1, key: 'other_key' },
      { version: 1, type: 'number' },
      { version: 1, options: ['a', 'a'] },
      { version: 1, options: [] },
    ])
      expect(updateCustomerFieldBodySchema.safeParse(body).success).toBe(false);
  });
});
