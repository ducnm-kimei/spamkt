import { describe, expect, it } from 'vitest';
import { BRAND_ICON_NAMES, brandIconPath, brandInfoSchema } from './brand-info.ts';

const V = '0123456789abcdef0123';

describe('brandInfoSchema', () => {
  it('accepts the default brand (all null)', () => {
    const all = { name: null, brandColor: null, iconVersion: null };
    expect(brandInfoSchema.parse(all)).toEqual(all);
  });
  it('accepts a full object', () => {
    const full = { name: 'Spa Hoa', brandColor: '#087970', iconVersion: V };
    expect(brandInfoSchema.parse(full)).toEqual(full);
  });
  it('strips unknown keys', () => {
    const out = brandInfoSchema.parse({ name: null, brandColor: null, iconVersion: null, x: 1 });
    expect(out).toEqual({ name: null, brandColor: null, iconVersion: null });
  });
  it.each([
    ['19-hex version', { name: 'a', brandColor: null, iconVersion: 'a'.repeat(19) }],
    ['uppercase version', { name: 'a', brandColor: null, iconVersion: 'ABCDEF0123456789ABCD' }],
    ['colour name', { name: 'a', brandColor: 'teal', iconVersion: null }],
    ['empty name', { name: '', brandColor: null, iconVersion: null }],
  ])('rejects %s', (_label, value) => {
    expect(brandInfoSchema.safeParse(value).success).toBe(false);
  });
});

describe('brandIconPath', () => {
  it('has no query without a version', () => {
    expect(brandIconPath('icon-192', null)).toBe('/api/brand/icon/icon-192');
  });
  it('adds the version', () => {
    expect(brandIconPath('icon-512', V)).toBe(`/api/brand/icon/icon-512?v=${V}`);
  });
  it('keeps the five names in order', () => {
    expect(BRAND_ICON_NAMES).toEqual([
      'favicon-32',
      'icon-192',
      'icon-512',
      'icon-512-maskable',
      'apple-touch-icon-180',
    ]);
  });
});
