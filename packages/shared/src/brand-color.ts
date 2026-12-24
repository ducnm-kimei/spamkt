// Tenant brand colour (S21-05a, Q-87 default (a)): one lowercase `#rrggbb` in tenants.settings.
// Older rows may still hold one of the eight legacy palette names; readers go through
// `storedBrandColor`. Imports only zod: portal.ts and api-contracts.ts both sit above this file.
import { z } from 'zod';

export const BRAND_COLORS = [
  'teal',
  'emerald',
  'blue',
  'violet',
  'pink',
  'red',
  'amber',
  'slate',
] as const;
export const brandColorSchema = z.enum(BRAND_COLORS);
export type BrandColor = z.infer<typeof brandColorSchema>;

export const BRAND_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;
/** Response shape: a hex colour, no transform. */
export const brandHexSchema = z.string().regex(BRAND_HEX_PATTERN);

/** The shade each legacy name resolved to (all >= 4.5:1 against white text). */
export const LEGACY_BRAND_COLOR_HEX = {
  teal: '#087970',
  emerald: '#0c7d48',
  blue: '#1f68bc',
  violet: '#7152b5',
  pink: '#a53c75',
  red: '#af3c3a',
  amber: '#915c08',
  slate: '#626975',
} as const satisfies Record<BrandColor, `#${string}`>;

/** Request shape: a hex (lowercased) or a legacy name (mapped to its hex). */
export const brandColorInputSchema = z.union([
  brandHexSchema.transform((hex) => hex.toLowerCase()),
  brandColorSchema.transform((name) => LEGACY_BRAND_COLOR_HEX[name]),
]);

/** A stored value as lowercase hex (legacy names mapped), null for anything else; never throws. */
export function storedBrandColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (BRAND_HEX_PATTERN.test(value)) return value.toLowerCase();
  const name = brandColorSchema.safeParse(value);
  return name.success ? LEGACY_BRAND_COLOR_HEX[name.data] : null;
}

/** The tenant colour wins; the portal colour is the fallback. */
export function resolveBrandColor(tenantValue: unknown, portalValue: unknown): string | null {
  return storedBrandColor(tenantValue) ?? storedBrandColor(portalValue);
}
