// S3-18l; US-CUS-03; brainstorm §3.16; invariant 2: the pure helpers of Settings -> customer data.
import { CUSTOMER_FIELD_KEY_PATTERN } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  customerFieldErrorKey,
  fieldKeyFromLabel,
  parseOptions,
} from '../lib/settings/customer-fields';
import { problem } from './helpers/api-harness';

describe('fieldKeyFromLabel', () => {
  it.each([
    ['Nghề nghiệp', 'nghe_nghiep'],
    ['Đồ uống ưa thích', 'do_uong_ua_thich'],
    ['  Nguồn  khách -- cũ ', 'nguon_khach_cu'],
    ['1 Sở thích', 'f_1_so_thich'],
    ['!!!', ''],
    ['', ''],
    ['a', ''],
  ])('turns %j into %j', (label, key) => {
    expect(fieldKeyFromLabel(label)).toBe(key);
  });

  it('cuts a long label to 40 characters that still match the key pattern', () => {
    const key = fieldKeyFromLabel('Sở thích đặc biệt của khách hàng thân thiết lâu năm tại spa');
    expect(key.length).toBeLessThanOrEqual(40);
    expect(key).toMatch(CUSTOMER_FIELD_KEY_PATTERN);
    expect(fieldKeyFromLabel('x'.repeat(60))).toBe('x'.repeat(40));
    expect(fieldKeyFromLabel(`${'a'.repeat(39)} b`)).toMatch(CUSTOMER_FIELD_KEY_PATTERN);
  });
});

describe('parseOptions', () => {
  it('keeps one trimmed option per line and drops blank and repeated lines', () => {
    expect(parseOptions(' Da dầu \n\n   \nDa khô\r\nDa dầu\nDa khô ')).toEqual([
      'Da dầu',
      'Da khô',
    ]);
    expect(parseOptions('')).toEqual([]);
  });
  it('keeps at most 50 options', () => {
    const text = Array.from({ length: 60 }, (_, i) => `Mục ${i}`).join('\n');
    expect(parseOptions(text)).toHaveLength(50);
  });
});

describe('customerFieldErrorKey', () => {
  const err = (status: number, code: string) =>
    ApiError.fromResponse(problem(status, code), {
      type: 'about:blank',
      title: 'x',
      status,
      code,
      instance: '/',
      requestId: 'r',
    });
  it.each([
    [409, 'FIELD_KEY_TAKEN', 'FIELD_KEY_TAKEN'],
    [409, 'FIELD_LIMIT_REACHED', 'FIELD_LIMIT_REACHED'],
    [409, 'VERSION_CONFLICT', 'VERSION_CONFLICT'],
    [403, 'PERMISSION_DENIED', 'generic'],
    [500, 'INTERNAL_ERROR', 'generic'],
  ])('maps %i %s to %s', (status, code, key) => {
    expect(customerFieldErrorKey(err(status, code))).toBe(key);
  });
  it('maps a non-API error to generic', () => {
    expect(customerFieldErrorKey(new Error('boom'))).toBe('generic');
  });
});
