import { describe, expect, it } from 'vitest';
import {
  BRAND_COLORS,
  brandColorInputSchema,
  LEGACY_BRAND_COLOR_HEX,
  resolveBrandColor,
  storedBrandColor,
} from './brand-color.ts';
import { contrastRatio, darkenForWhiteText } from './portal.ts';

describe('brandColorInputSchema', () => {
  it.each([
    ['#1F68BC', '#1f68bc'],
    ['blue', '#1f68bc'],
    ['pink', '#a53c75'],
  ])('accepts %s as %s', (input, expected) => {
    expect(brandColorInputSchema.parse(input)).toBe(expected);
  });

  it.each(['#12345', '#1234567', '1f68bc', '#gggggg', '', ' #1f68bc', 'Blue', 'purple', null, 5])(
    'rejects %j',
    (input) => {
      expect(brandColorInputSchema.safeParse(input).success).toBe(false);
    },
  );
});

describe('legacy palette', () => {
  it('has a hex for every legacy name and nothing else', () => {
    expect(Object.keys(LEGACY_BRAND_COLOR_HEX).sort()).toEqual([...BRAND_COLORS].sort());
  });

  it.each(BRAND_COLORS)('%s already reads at AA on white text', (name) => {
    const hex = LEGACY_BRAND_COLOR_HEX[name];
    expect(contrastRatio(hex, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(darkenForWhiteText(hex)).toEqual({ color: hex, darkened: false });
  });

  it('darkens a light colour once, then leaves the result alone', () => {
    const first = darkenForWhiteText('#ffcc00');
    expect(first.darkened).toBe(true);
    expect(contrastRatio(first.color, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(darkenForWhiteText(first.color)).toEqual({ color: first.color, darkened: false });
  });
});

describe('storedBrandColor', () => {
  it('normalises stored hex and legacy names', () => {
    expect(storedBrandColor('#AA3366')).toBe('#aa3366');
    expect(storedBrandColor('teal')).toBe('#087970');
  });

  it.each(['#fff', 'rubbish', null, undefined, 5, {}])('returns null for %j', (value) => {
    expect(storedBrandColor(value)).toBeNull();
  });
});

describe('resolveBrandColor', () => {
  it('prefers the tenant value, then the portal value', () => {
    expect(resolveBrandColor('teal', '#123456')).toBe('#087970');
    expect(resolveBrandColor(null, '#123456')).toBe('#123456');
    expect(resolveBrandColor('x', 'y')).toBeNull();
  });
});
