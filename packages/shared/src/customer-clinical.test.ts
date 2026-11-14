// S3-12b; Q-28 (1a); brainstorm §3.5: the tenant's consent text version label and its effective value.
// S3-12c (brainstorm §3.6): the clinical error codes and closed lists.
import { describe, expect, it } from 'vitest';
import {
  CLINICAL_ERROR_CODES,
  CLINICAL_PROFILE_FIELDS,
  CLINICAL_SECTIONS,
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
    expect(CLINICAL_SECTIONS).toEqual(['profile', 'notes', 'photos', 'photo']);
  });
});
