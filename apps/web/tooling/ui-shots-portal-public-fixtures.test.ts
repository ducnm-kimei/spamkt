// @vitest-environment node
import {
  portalPublicBranchDetailSchema,
  portalPublicBranchListSchema,
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  portalPublicPackageListSchema,
  portalPublicPackageSchema,
  portalPublicServiceDetailSchema,
  portalPublicServiceListSchema,
  portalPublicSlotsSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  PORTAL_FIXTURE_BRANCH_ID,
  PORTAL_FIXTURE_PACKAGE_ID,
  PORTAL_FIXTURE_SERVICE_ID,
  PORTAL_PUBLIC_FIXTURE_PATTERNS,
  portalPublicFixture,
} from './ui-shots-portal-public-fixtures.mjs';

type Variant = 'brandA' | 'brandAPhase2' | 'brandB' | 'empty' | 'error' | 'off';
const base = '/api/portal/public';
const get = (variant: Variant, path: string) => portalPublicFixture(variant, path, 'GET');
const variants: Variant[] = ['brandA', 'brandAPhase2', 'brandB', 'empty', 'error', 'off'];
const home = (variant: Variant) =>
  get(variant, `${base}/home`).body as {
    spa: {
      displayName: string;
      primaryColor: string;
      coverUrl: string | null;
      showPrices: boolean;
      termsVersion: string | null;
    };
    features: { phase2: boolean };
    branches: unknown[];
  };

describe('ui-shots portal public fixture', () => {
  it('home parses for every variant and only brandAPhase2 has phase2', () => {
    for (const variant of ['brandA', 'brandAPhase2', 'brandB', 'empty'] as const) {
      expect(() => portalPublicHomeSchema.parse(home(variant))).not.toThrow();
      expect(home(variant).features.phase2).toBe(variant === 'brandAPhase2');
    }
  });

  it('matches the shared schemas on every GET path for brand variants', () => {
    for (const variant of ['brandA', 'brandB'] as const) {
      const checks: [string, { parse: (value: unknown) => unknown }][] = [
        ['home', portalPublicHomeSchema],
        ['manifest', portalPublicManifestSchema],
        ['branches', portalPublicBranchListSchema],
        ['services', portalPublicServiceListSchema],
        [`branches/${PORTAL_FIXTURE_BRANCH_ID}`, portalPublicBranchDetailSchema],
        [`services/${PORTAL_FIXTURE_SERVICE_ID}`, portalPublicServiceDetailSchema],
        ['slots?branch=a&service=b&date=2026-12-10', portalPublicSlotsSchema],
      ];
      for (const [path, schema] of checks) {
        const result = get(variant, `${base}/${path}`);
        expect(result.status).toBe(200);
        expect(() => schema.parse(result.body)).not.toThrow();
      }
    }
  });

  it('differs between the two brands', () => {
    expect(home('brandA').spa.displayName).not.toBe(home('brandB').spa.displayName);
    expect(home('brandA').spa.primaryColor).not.toBe(home('brandB').spa.primaryColor);
    expect(home('brandA').branches).toHaveLength(2);
    expect(home('brandB').branches).toHaveLength(1);
    expect(home('brandB').spa.coverUrl).toBeNull();
    expect(home('brandB').spa.showPrices).toBe(false);
    expect(home('brandA').spa.termsVersion).toBe('draft-1');
    expect(home('brandB').spa.termsVersion).toBeNull();
    expect(home('empty').spa.termsVersion).toBeNull();
  });

  it('serves an open app with nothing in it', () => {
    const result = get('empty', `${base}/home`);
    expect(result.status).toBe(200);
    expect(portalPublicHomeSchema.parse(result.body).branches).toEqual([]);
    expect(get('empty', `${base}/branches`).body).toEqual({ branches: [] });
    expect(get('empty', `${base}/services`).body).toEqual({ services: [] });
  });

  it('fails every GET for error and off', () => {
    for (const path of [
      'home',
      'branches',
      'services',
      'manifest',
      `branches/${PORTAL_FIXTURE_BRANCH_ID}`,
      'packages',
      `packages/${PORTAL_FIXTURE_PACKAGE_ID}`,
    ]) {
      expect(get('error', `${base}/${path}`).status).toBe(500);
      const off = get('off', `${base}/${path}`);
      expect(off.status).toBe(404);
      expect(off.body).toEqual({ code: 'PORTAL_UNAVAILABLE' });
    }
  });

  it('hides unknown ids and paths, and rejects writes', () => {
    const unknown = '0199f000-0000-7000-8000-00000000ffff';
    expect(get('brandA', `${base}/branches/${unknown}`).status).toBe(404);
    expect(get('brandA', `${base}/services/${unknown}`).status).toBe(404);
    expect(get('brandA', `${base}/nothing`).status).toBe(404);
    for (const variant of variants) {
      expect(portalPublicFixture(variant, `${base}/home`, 'POST').status).toBe(409);
      const post = portalPublicFixture(variant, `${base}/packages`, 'POST');
      expect(post.status).toBe(409);
      expect(post.body).toEqual({ code: 'UI_SHOTS_READ_ONLY' });
    }
  });

  it('keeps private data out of every response', () => {
    const paths = [
      'home',
      'branches',
      `branches/${PORTAL_FIXTURE_BRANCH_ID}`,
      'manifest',
      'packages',
      `packages/${PORTAL_FIXTURE_PACKAGE_ID}`,
    ];
    for (const variant of variants) {
      for (const path of paths) {
        const json = JSON.stringify(get(variant, `${base}/${path}`).body);
        expect(json).not.toMatch(/(\b0)\d{9}\b/);
        expect(json).not.toMatch(/tenantId|token/);
      }
    }
    expect(PORTAL_PUBLIC_FIXTURE_PATTERNS).toEqual(['**/api/portal/public/**']);
  });

  it('serves public packages that match the shared schemas', () => {
    const a = get('brandA', `${base}/packages`);
    expect(a.status).toBe(200);
    const listA = portalPublicPackageListSchema.parse(a.body);
    expect(listA.packages).toHaveLength(3);
    for (const pack of listA.packages) expect(pack.referencePriceVnd).toBeDefined();

    const b = get('brandB', `${base}/packages`);
    expect(b.status).toBe(200);
    const listB = portalPublicPackageListSchema.parse(b.body);
    expect(listB.packages).toHaveLength(1);
    expect(listB.packages[0]?.referencePriceVnd).toBeUndefined();
    expect(JSON.stringify(b.body)).not.toContain('referencePriceVnd');

    const empty = get('empty', `${base}/packages`);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ packages: [] });

    const detail = get('brandA', `${base}/packages/${PORTAL_FIXTURE_PACKAGE_ID}`);
    expect(detail.status).toBe(200);
    expect(() => portalPublicPackageSchema.parse(detail.body)).not.toThrow();
  });

  it('hides unknown package ids', () => {
    const unknown = '0199f000-0000-7000-8000-00000000ffff';
    for (const [variant, packageId] of [
      ['brandA', unknown],
      ['brandB', '0199f000-0000-7000-8000-00000000c302'],
    ] as const) {
      const result = get(variant, `${base}/packages/${packageId}`);
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ code: 'NOT_FOUND' });
    }
  });
});
