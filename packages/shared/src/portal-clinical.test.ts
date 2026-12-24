import { describe, expect, it } from 'vitest';
import {
  PORTAL_CLINICAL_ERROR_CODES,
  PORTAL_CONSENT_DEFAULT_TEXT_VERSION,
  PORTAL_CLINICAL_LIMITS,
  portalClinicalViewSchema,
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

describe('portalClinicalViewSchema', () => {
  const id = '0192f3a0-0000-7000-8000-000000000001';
  const at = '2026-12-01T03:00:00.000Z';
  const photo = {
    id,
    kind: 'before',
    takenOn: '2026-12-01',
    createdAt: at,
    url: 'https://files.example.test/p.jpg?X-Amz-Expires=300',
    expiresAt: at,
  };
  const session = (over: Record<string, unknown> = {}) => ({
    appointmentId: id,
    startsAt: at,
    metrics: { skinScore: 70, pigmentLevel: 'low' },
    notes: [{ id, kind: 'session_note', body: 'ok', createdAt: at }],
    photos: [photo],
    ...over,
  });
  const view = (over: Record<string, unknown> = {}) => ({
    packageId: id,
    profile: null,
    sessions: [],
    ...over,
  });

  it('accepts an empty view and a full session', () => {
    expect(portalClinicalViewSchema.safeParse(view()).success).toBe(true);
    expect(
      portalClinicalViewSchema.safeParse(
        view({
          profile: { skinCondition: 'a', allergies: null, contraindications: null, updatedAt: at },
          sessions: [session()],
        }),
      ).success,
    ).toBe(true);
  });
  it('caps the sessions', () => {
    const many = Array.from({ length: PORTAL_CLINICAL_LIMITS.sessions + 1 }, () => session());
    expect(portalClinicalViewSchema.safeParse(view({ sessions: many })).success).toBe(false);
  });
  it.each([
    ['top level', view({ customerId: id })],
    ['session', view({ sessions: [session({ visibility: 'customer' })] })],
    [
      'note',
      view({
        sessions: [
          session({ notes: [{ id, kind: 'session_note', body: 'x', createdAt: at, author: 'n' }] }),
        ],
      }),
    ],
    ['photo', view({ sessions: [session({ photos: [{ ...photo, storageKey: 'k' }] })] })],
    [
      'profile',
      view({
        profile: {
          skinCondition: null,
          allergies: null,
          contraindications: null,
          updatedAt: at,
          version: 1,
        },
      }),
    ],
  ])('rejects an extra key at the %s level', (_level, body) => {
    expect(portalClinicalViewSchema.safeParse(body).success).toBe(false);
  });
  it('rejects a non-URL url and a skin score above 100', () => {
    expect(
      portalClinicalViewSchema.safeParse(
        view({ sessions: [session({ photos: [{ ...photo, url: 'not a url' }] })] }),
      ).success,
    ).toBe(false);
    expect(
      portalClinicalViewSchema.safeParse(
        view({ sessions: [session({ metrics: { skinScore: 101, pigmentLevel: 'low' } })] }),
      ).success,
    ).toBe(false);
  });
});
