import { describe, expect, it } from 'vitest';
import { portalPublicHomeSchema } from './portal-public.ts';

const spa = {
  displayName: 'Lavender Spa',
  intro: null,
  primaryColor: '#b6457f',
  logoUrl: null,
  coverUrl: null,
  showPrices: false,
};

const home = (spaFields: Record<string, unknown>) => ({
  spa: spaFields,
  branches: [],
  serviceGroups: [],
});

const parses = (spaFields: Record<string, unknown>) =>
  portalPublicHomeSchema.safeParse(home(spaFields)).success;

describe('portalPublicHomeSchema termsVersion', () => {
  it('parses a home with a terms version', () => {
    expect(parses({ ...spa, termsVersion: 'draft-1' })).toBe(true);
  });

  it('parses a null terms version', () => {
    expect(parses({ ...spa, termsVersion: null })).toBe(true);
  });

  it('rejects a home without termsVersion', () => {
    expect(parses(spa)).toBe(false);
  });

  it.each([
    ['empty string', '', false],
    ['50 characters', 'x'.repeat(50), true],
    ['51 characters', 'x'.repeat(51), false],
    ['number', 1, false],
  ])('handles %s as termsVersion', (_name, value, expected) => {
    expect(parses({ ...spa, termsVersion: value })).toBe(expected);
  });

  it('rejects an extra key in spa', () => {
    expect(parses({ ...spa, termsVersion: 'draft-1', extra: true })).toBe(false);
  });
});
