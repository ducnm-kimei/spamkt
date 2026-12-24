import { describe, expect, it } from 'vitest';
import {
  contrastRatio,
  darkenForWhiteText,
  portalBranchBodySchema,
  portalPackagePublicationSchema,
  portalServiceBodySchema,
  portalSettingsBodySchema,
  portalSettingsSchema,
  portalSettingsViewSchema,
} from './portal.ts';
import { portalPublicPackageSchema } from './portal-public.ts';

const body = {
  version: 0,
  enabled: false,
  displayName: 'Spa',
  intro: null,
  primaryColor: '#b6457f',
  showPrices: false,
  senderChannelAccountId: null,
  visitReminderText: null,
  consentTextVersion: null,
  termsVersion: null,
  clinicalDefaultPhotosVisible: true,
  clinicalDefaultNotesVisible: false,
};

describe('portal brand contrast', () => {
  it('implements WCAG contrast for black, white and identical colours', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBe(21);
    expect(contrastRatio('#B6457F', '#b6457f')).toBe(1);
  });
  it.each(['#b6457f', '#000000'])('keeps accessible %s unchanged', (color) => {
    expect(darkenForWhiteText(color)).toEqual({ color, darkened: false });
  });
  it.each(['#ffcc00', '#FFFFFF', '#7fd4c1'])(
    'darkens %s deterministically and idempotently',
    (hex) => {
      const result = darkenForWhiteText(hex);
      expect(result.darkened).toBe(true);
      expect(result.color).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrastRatio(result.color, '#ffffff')).toBeGreaterThanOrEqual(4.5);
      expect(darkenForWhiteText(hex)).toEqual(result);
      expect(darkenForWhiteText(result.color)).toEqual({ color: result.color, darkened: false });
    },
  );
});

describe('portal contracts', () => {
  it.each(['consentTextVersion', 'termsVersion'] as const)(
    'validates %s with the shared consent version contract',
    (field) => {
      for (const value of ['v1', '2026-12.1', null]) {
        expect(portalSettingsBodySchema.safeParse({ ...body, [field]: value }).success).toBe(true);
      }
      for (const value of [' ', 'v2 Tet', '-x', 'x'.repeat(41)]) {
        expect(portalSettingsBodySchema.safeParse({ ...body, [field]: value }).success).toBe(false);
      }
    },
  );
  it('keeps existing version labels readable in settings responses', () => {
    expect(
      portalSettingsSchema.safeParse({
        ...body,
        consentTextVersion: 'v2 Tet',
        termsVersion: 'x'.repeat(50),
        logoUrl: null,
        coverUrl: null,
      }).success,
    ).toBe(true);
  });
  it.each(['', 'x'.repeat(81)])('rejects invalid display name %s', (displayName) => {
    expect(portalSettingsBodySchema.safeParse({ ...body, displayName }).success).toBe(false);
  });
  it('trims names and normalizes colours and UUIDs', () => {
    const id = '019ABCDF-1234-7000-8000-0123456789AB';
    expect(
      portalSettingsBodySchema.parse({
        ...body,
        displayName: '  x  ',
        primaryColor: '#B6457F',
        senderChannelAccountId: id,
      }),
    ).toMatchObject({
      displayName: 'x',
      primaryColor: '#b6457f',
      senderChannelAccountId: id.toLowerCase(),
    });
  });
  it.each([
    { primaryColor: 'b6457f' },
    { primaryColor: '#fff' },
    { extra: true },
    { intro: 'x'.repeat(1001) },
    { visitReminderText: 'x'.repeat(301) },
    { version: -1 },
    { consentTextVersion: '' },
    { termsVersion: 'x'.repeat(51) },
  ])('rejects invalid settings %j', (patch) => {
    expect(portalSettingsBodySchema.safeParse({ ...body, ...patch }).success).toBe(false);
  });
  it.each(['http://zalo.me/x', 'https://zalo.me.evil.test/x', 'https://zalo.me/'])(
    'rejects invalid Zalo URL %s',
    (zaloUrl) => {
      expect(
        portalBranchBodySchema.safeParse({
          version: 0,
          published: true,
          publicPhone: null,
          zaloUrl,
          sortOrder: 0,
        }).success,
      ).toBe(false);
    },
  );
  it('keeps an absent public description distinct from explicit null', () => {
    const service = { version: 0, published: true, sortOrder: 0 };
    expect(portalServiceBodySchema.parse(service)).not.toHaveProperty('publicDescription');
    expect(portalServiceBodySchema.parse({ ...service, publicDescription: null })).toHaveProperty(
      'publicDescription',
      null,
    );
  });
  it('validates a settings view with nullable signed asset URLs and closed warnings', () => {
    const view = {
      settings: { ...body, logoUrl: null, coverUrl: 'https://example.test/cover' },
      branches: [],
      services: [],
      packages: [],
      products: [],
      warnings: ['PRIMARY_COLOR_DARKENED'],
    };
    expect(portalSettingsViewSchema.safeParse(view).success).toBe(true);
    expect(portalSettingsViewSchema.safeParse({ ...view, warnings: ['OTHER'] }).success).toBe(
      false,
    );
  });
});

const uuidA = '0190a3a0-0000-7000-8000-000000000001';
const publicPackage = {
  id: uuidA,
  name: 'Package',
  description: null,
  imageUrl: null,
  items: [{ serviceName: 'Facial', sessionsIncluded: 3 }],
};
describe('package publication schemas', () => {
  it('requires packages and products in the settings view', () => {
    const view = {
      settings: { ...body, logoUrl: null, coverUrl: null },
      branches: [],
      services: [],
      warnings: [],
    };
    expect(portalSettingsViewSchema.safeParse(view).success).toBe(false);
    expect(
      portalSettingsViewSchema.safeParse({ ...view, packages: [], products: [] }).success,
    ).toBe(true);
  });
  it('rejects extra keys on a publication row', () => {
    const row = {
      packageId: uuidA,
      name: 'Package',
      itemCount: 1,
      blockedByArchivedService: false,
      version: 0,
      published: false,
      publicDescription: null,
      sortOrder: 0,
    };
    expect(portalPackagePublicationSchema.safeParse(row).success).toBe(true);
    expect(portalPackagePublicationSchema.safeParse({ ...row, extra: 1 }).success).toBe(false);
  });
  it('bounds public package items and sessions', () => {
    expect(portalPublicPackageSchema.safeParse(publicPackage).success).toBe(true);
    expect(portalPublicPackageSchema.safeParse({ ...publicPackage, items: [] }).success).toBe(
      false,
    );
    const item = { serviceName: 'Facial', sessionsIncluded: 1 };
    expect(
      portalPublicPackageSchema.safeParse({ ...publicPackage, items: Array(6).fill(item) }).success,
    ).toBe(false);
    // S31-03: null is an unlimited line of a time package.
    expect(
      portalPublicPackageSchema.safeParse({
        ...publicPackage,
        items: [{ serviceName: 'Facial', sessionsIncluded: null }],
      }).success,
    ).toBe(true);
    for (const sessionsIncluded of [0, 101])
      expect(
        portalPublicPackageSchema.safeParse({
          ...publicPackage,
          items: [{ serviceName: 'Facial', sessionsIncluded }],
        }).success,
      ).toBe(false);
  });
});
