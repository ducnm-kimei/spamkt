import { z } from 'zod';

export const portalPublicHomeSchema = z.strictObject({
  spa: z.strictObject({
    displayName: z.string(),
    intro: z.string().nullable(),
    primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    logoUrl: z.url().nullable(),
    coverUrl: z.url().nullable(),
    showPrices: z.boolean(),
  }),
  branches: z.array(
    z.strictObject({ id: z.uuid(), name: z.string(), address: z.string().nullable() }),
  ),
  serviceGroups: z.array(
    z.strictObject({
      category: z.string().nullable(),
      services: z.array(
        z.strictObject({
          id: z.uuid(),
          name: z.string(),
          durationMinutes: z.int().positive(),
          referencePriceVnd: z.int().nonnegative().optional(),
        }),
      ),
    }),
  ),
});

export const portalPublicManifestSchema = z.strictObject({
  id: z.literal('/khach/'),
  start_url: z.literal('/khach/'),
  scope: z.literal('/khach/'),
  name: z.string(),
  short_name: z.string(),
  display: z.literal('standalone'),
  background_color: z.literal('#ffffff'),
  theme_color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  icons: z.array(
    z.strictObject({
      src: z.url(),
      sizes: z.literal('512x512'),
      type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
      purpose: z.literal('any'),
    }),
  ),
});
export type PortalPublicHome = z.infer<typeof portalPublicHomeSchema>;
export type PortalPublicManifest = z.infer<typeof portalPublicManifestSchema>;
