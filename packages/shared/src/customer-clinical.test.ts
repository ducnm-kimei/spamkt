// S3-12b; Q-28 (1a); brainstorm §3.5: the tenant's consent text version label and its effective value.
import { describe, expect, it } from 'vitest';
import {
  CONSENT_TEXT_VERSION_PATTERN,
  consentTextVersionSchema,
  effectiveConsentTextVersion,
} from './customer-clinical.ts';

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
