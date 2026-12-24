// S3-12b; Q-28 (1a); brainstorm §3.5: the tenant's consent text version label and its effective value.
// S3-12c (brainstorm §3.6): the clinical error codes and closed lists.
import { describe, expect, it } from 'vitest';
import {
  CLINICAL_ERROR_CODES,
  CLINICAL_PROFILE_FIELDS,
  CLINICAL_SECTIONS,
  CLINICAL_VISIBILITIES,
  clinicalMetricsPutSchema,
  clinicalMetricsValueSchema,
  clinicalVisibilityPutSchema,
  CONSENT_METHODS,
  CONSENT_STATUSES,
  CONSENT_TEXT_VERSION_PATTERN,
  consentTextVersionSchema,
  effectiveConsentTextVersion,
} from './customer-clinical.ts';
import { CUSTOMER_ERROR_CODES } from './customers.ts';
import { ERROR_CODE_PATTERN } from './errors.ts';

describe('consentTextVersionSchema', () => {
  it.each(['v1', '2026.11', 'VB-01_a', 'a'.repeat(40)])('accepts %j', (value) => {
    expect(consentTextVersionSchema.safeParse(value).success).toBe(true);
    expect(CONSENT_TEXT_VERSION_PATTERN.test(value)).toBe(true);
  });
  it.each(['', ' v1', 'v 1', '-v1', 'a'.repeat(41), 'v1\n', '<b>', 'phiên1', 1, null])(
    'rejects %j',
    (value) => {
      expect(consentTextVersionSchema.safeParse(value).success).toBe(false);
    },
  );
});

describe('effectiveConsentTextVersion', () => {
  it.each([
    [undefined],
    [null],
    [{}],
    [{ clinical: 'x' }],
    [{ clinical: {} }],
    [{ clinical: { consentTextVersion: 'v 1' } }],
    [{ clinical: { consentTextVersion: 1 } }],
    [{ clinical: { consentTextVersion: null } }],
  ])('%j has no version', (settings) => {
    expect(effectiveConsentTextVersion(settings)).toBeNull();
  });
  it('reads a valid stored label, ignoring sibling keys', () => {
    expect(effectiveConsentTextVersion({ clinical: { consentTextVersion: 'v2' } })).toBe('v2');
    expect(
      effectiveConsentTextVersion({ inbox: {}, clinical: { other: 1, consentTextVersion: 'v2' } }),
    ).toBe('v2');
  });
});

describe('CLINICAL_ERROR_CODES (S3-12c)', () => {
  it('are stable error codes', () => {
    for (const code of Object.values(CLINICAL_ERROR_CODES))
      expect(code).toMatch(ERROR_CODE_PATTERN);
    expect(Object.keys(CLINICAL_ERROR_CODES)).toEqual(Object.values(CLINICAL_ERROR_CODES));
  });
  it('share only VERSION_CONFLICT with CUSTOMER_ERROR_CODES', () => {
    const customer = new Set<string>(Object.values(CUSTOMER_ERROR_CODES));
    expect(Object.values(CLINICAL_ERROR_CODES).filter((code) => customer.has(code))).toEqual([
      'VERSION_CONFLICT',
    ]);
  });
  it('name the closed lists of the consent and clinical contracts', () => {
    expect(CONSENT_STATUSES).toEqual(['granted', 'withdrawn']);
    expect(CONSENT_METHODS).toEqual(['staff_attested', 'customer_link', 'paper']);
    expect(CLINICAL_PROFILE_FIELDS).toEqual(['skin_condition', 'allergies', 'contraindications']);
    expect(CLINICAL_SECTIONS).toEqual(['profile', 'notes', 'photos', 'photo', 'metrics']);
  });
});

describe('clinical session metrics and visibility (S13-03a)', () => {
  it('lists the visibilities and the new error code', () => {
    expect(CLINICAL_VISIBILITIES).toEqual(['customer', 'internal']);
    expect(CLINICAL_ERROR_CODES.SESSION_NOT_STARTED).toBe('SESSION_NOT_STARTED');
  });
  it.each([
    { skinScore: 0, pigmentLevel: 'low' },
    { skinScore: 100, pigmentLevel: 'high' },
    { skinScore: 76, pigmentLevel: 'medium' },
  ])('metrics value accepts %j', (value) => {
    expect(clinicalMetricsValueSchema.safeParse(value).success).toBe(true);
    expect(clinicalMetricsPutSchema.safeParse({ ...value, version: 0 }).success).toBe(true);
  });
  it.each([
    { skinScore: 101, pigmentLevel: 'low' },
    { skinScore: -1, pigmentLevel: 'low' },
    { skinScore: 7.5, pigmentLevel: 'low' },
    { skinScore: '80', pigmentLevel: 'low' },
    { skinScore: 80, pigmentLevel: 'none' },
    { skinScore: 80 },
    { pigmentLevel: 'low' },
    { skinScore: 80, pigmentLevel: 'low', note: 'extra' },
  ])('metrics value rejects %j', (value) => {
    expect(clinicalMetricsValueSchema.safeParse(value).success).toBe(false);
  });
  it('metrics PUT needs an integer version in 0..2147483647', () => {
    const value = { skinScore: 50, pigmentLevel: 'low' };
    expect(clinicalMetricsPutSchema.safeParse({ ...value, version: 2147483647 }).success).toBe(
      true,
    );
    for (const version of [-1, 2147483648, 1.5, '1', undefined])
      expect(clinicalMetricsPutSchema.safeParse({ ...value, version }).success).toBe(false);
  });
  it('visibility PUT is strict', () => {
    const body = {
      itemKind: 'photo',
      itemId: '0192f0c0-0000-7000-8000-000000000001',
      visibility: 'customer',
    };
    expect(clinicalVisibilityPutSchema.safeParse(body).success).toBe(true);
    for (const bad of [
      { ...body, itemKind: 'profile' },
      { ...body, itemId: 'x' },
      { ...body, visibility: 'public' },
      { ...body, extra: 1 },
    ])
      expect(clinicalVisibilityPutSchema.safeParse(bad).success).toBe(false);
  });
});
