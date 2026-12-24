// Public brand info (S23-02a): what the public brand routes tell a client about the tenant of the
// host. `name === null` means the default spamkt brand. `iconVersion` is the version of the set that
// `GET /brand/icon/:name` serves, null only together with a null name.
import { z } from 'zod';
import { brandHexSchema } from './brand-color.ts';

/** The installed-app icon set of a tenant: `tenants/<tid>/branding/icons/<version>/<name>.png`. */
export const BRAND_ICON_NAMES = [
  'favicon-32',
  'icon-192',
  'icon-512',
  'icon-512-maskable',
  'apple-touch-icon-180',
] as const;
export type BrandIconName = (typeof BRAND_ICON_NAMES)[number];

// Not strict: the web tolerates fields added later.
export const brandInfoSchema = z.object({
  name: z.string().min(1).max(200).nullable(),
  brandColor: brandHexSchema.nullable(),
  iconVersion: z
    .string()
    .regex(/^[0-9a-f]{20}$/)
    .nullable(),
});
export type BrandInfo = z.infer<typeof brandInfoSchema>;

/** The path of one icon, with the version as cache key when known. */
export function brandIconPath(name: BrandIconName, version: string | null): string {
  return `/api/brand/icon/${name}${version === null ? '' : `?v=${version}`}`;
}
