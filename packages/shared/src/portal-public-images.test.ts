import { describe, expect, it } from 'vitest';
import {
  portalPublicBranchDetailSchema,
  portalPublicHomeSchema,
  portalPublicProductSchema,
  portalPublicServiceDetailSchema,
  portalPublicServiceListSchema,
  portalPublicServiceSummarySchema,
} from './portal-public.ts';

const id = '0198f0a0-0000-7000-8000-000000000001';
const url = 'https://storage.example.test/tenants/x/portal/a.png?sig=1';

const summary = {
  id,
  name: 'Facial',
  category: null,
  durationMinutes: 30,
  imageUrl: null,
};
const detail = { ...summary, publicDescription: null, branches: [{ id, name: 'Branch' }] };
const branchDetail = {
  id,
  name: 'Branch',
  address: null,
  publicPhoneE164: null,
  zaloUrl: null,
  openingHours: [],
  closures: [],
  services: [summary],
};
const product = {
  id,
  name: 'Serum',
  category: null,
  unit: 'chai',
  description: null,
  imageUrl: null,
};
const homeWith = (service: Record<string, unknown>) => ({
  spa: {
    displayName: 'Spa',
    intro: null,
    primaryColor: '#b6457f',
    logoUrl: null,
    coverUrl: null,
    showPrices: false,
    termsVersion: null,
  },
  features: { phase2: false },
  branches: [],
  serviceGroups: [{ category: null, services: [service] }],
});
const inline = { id, name: 'Facial', durationMinutes: 30, imageUrl: null };

const without = (value: Record<string, unknown>, key: string) => {
  const copy = { ...value };
  delete copy[key];
  return copy;
};

const cases: [
  string,
  (imageFields: Record<string, unknown>) => unknown,
  Record<string, unknown>,
][] = [
  ['summary', (v) => portalPublicServiceSummarySchema.safeParse(v), summary],
  ['service list', (v) => portalPublicServiceListSchema.safeParse({ services: [v] }), summary],
  ['service detail', (v) => portalPublicServiceDetailSchema.safeParse(v), detail],
  [
    'branch detail service',
    (v) => portalPublicBranchDetailSchema.safeParse({ ...branchDetail, services: [v] }),
    summary,
  ],
  ['home inline group', (v) => portalPublicHomeSchema.safeParse(homeWith(v)), inline],
  ['product', (v) => portalPublicProductSchema.safeParse(v), product],
];

describe.each(cases)('public image url on %s', (_name, parse, base) => {
  const ok = (v: Record<string, unknown>) => (parse(v) as { success: boolean }).success;

  it('accepts a null imageUrl', () => {
    expect(ok(base)).toBe(true);
  });

  it('accepts a valid URL', () => {
    expect(ok({ ...base, imageUrl: url })).toBe(true);
  });

  it('rejects a missing imageUrl', () => {
    expect(ok(without(base, 'imageUrl'))).toBe(false);
  });

  it('rejects a non-URL imageUrl', () => {
    expect(ok({ ...base, imageUrl: 'not a url' })).toBe(false);
    expect(ok({ ...base, imageUrl: 5 })).toBe(false);
  });

  it('rejects an extra imageKey or image_key (strict)', () => {
    expect(ok({ ...base, imageKey: 'tenants/t/portal/a.png' })).toBe(false);
    expect(ok({ ...base, image_key: 'tenants/t/portal/a.png' })).toBe(false);
  });

  it('still accepts the optional reference price', () => {
    expect(ok({ ...base, referencePriceVnd: 150000 })).toBe(true);
    expect(ok({ ...base, referencePriceVnd: -1 })).toBe(false);
  });
});
