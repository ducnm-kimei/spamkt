import { describe, expect, it } from 'vitest';
import {
  PORTAL_CLINICAL_ERROR_CODES,
  PORTAL_CONSENT_DEFAULT_TEXT_VERSION,
  portalConsentBodySchema,
  portalConsentsSchema,
  portalConsentTextVersion,
} from './portal-clinical.ts';

describe('portalConsentTextVersion', () => {
  it('falls back to the default when unset', () => {
    expect(portalConsentTextVersion(null)).toBe(PORTAL_CONSENT_DEFAULT_TEXT_VERSION);
    expect(PORTAL_CONSENT_DEFAULT_TEXT_VERSION).toBe('system-v1');
  });
  it('keeps a well-formed label', () => {
    expect(portalConsentTextVersion('v2')).toBe('v2');
  });
  it.each(['a'.repeat(45), 'a b', ''])('treats %j as not configured', (stored) => {
    expect(portalConsentTextVersion(stored)).toBeNull();
  });
});

describe('portalConsentBodySchema', () => {
  it('accepts a grant with a label and a withdrawal without one', () => {
    expect(
      portalConsentBodySchema.safeParse({
        kind: 'portal_clinical_view',
        status: 'granted',
        textVersion: 'v2',
      }).success,
    ).toBe(true);
    expect(
      portalConsentBodySchema.safeParse({ kind: 'portal_clinical_view', status: 'withdrawn' })
        .success,
    ).toBe(true);
  });
  it.each([
    ['an extra key', { kind: 'portal_clinical_view', status: 'granted', textVersion: 'v2', x: 1 }],
    [
      'a withdrawal with a version',
      { kind: 'portal_clinical_view', status: 'withdrawn', textVersion: 'v2' },
    ],
    ['a grant without a version', { kind: 'portal_clinical_view', status: 'granted' }],
    ['kind clinical_data', { kind: 'clinical_data', status: 'granted', textVersion: 'v2' }],
    [
      'a free-text version',
      { kind: 'portal_clinical_view', status: 'granted', textVersion: 'a b' },
    ],
    ['no kind', { status: 'withdrawn' }],
  ])('rejects %s', (_name, body) => {
    expect(portalConsentBodySchema.safeParse(body).success).toBe(false);
  });
});

describe('portalConsentsSchema', () => {
  const ok = {
    portalClinicalView: {
      status: 'granted',
      textVersion: 'system-v1',
      recordedAt: '2026-12-20T03:00:00.000Z',
    },
    clinicalDataGranted: true,
    clinicalViewAllowed: true,
    currentTextVersion: 'system-v1',
  };
  it('accepts the answer and a null consent', () => {
    expect(portalConsentsSchema.safeParse(ok).success).toBe(true);
    expect(
      portalConsentsSchema.safeParse({ ...ok, portalClinicalView: null, currentTextVersion: null })
        .success,
    ).toBe(true);
  });
  it('rejects an extra key and a bad status', () => {
    expect(portalConsentsSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(
      portalConsentsSchema.safeParse({
        ...ok,
        portalClinicalView: { ...ok.portalClinicalView, status: 'revoked' },
      }).success,
    ).toBe(false);
  });
});

describe('PORTAL_CLINICAL_ERROR_CODES', () => {
  it('names the stale-label code', () => {
    expect(PORTAL_CLINICAL_ERROR_CODES.CONSENT_TEXT_CHANGED).toBe('CONSENT_TEXT_CHANGED');
  });
});
