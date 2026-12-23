import { z } from 'zod';
import { START_MODES } from './booking-availability.ts';
import { PACKAGE_ITEMS_MAX } from './customer-package.ts';

export const portalPublicHomeSchema = z.strictObject({
  spa: z.strictObject({
    displayName: z.string(),
    intro: z.string().nullable(),
    primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    logoUrl: z.url().nullable(),
    coverUrl: z.url().nullable(),
    showPrices: z.boolean(),
    termsVersion: z.string().min(1).max(50).nullable(),
  }),
  features: z.strictObject({ phase2: z.boolean() }),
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
          imageUrl: z.url().nullable(),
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
  background_color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  theme_color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  // The spa's icons from the same-origin brand route (tenant from Host), cache-keyed by the
  // published icon version when one exists so a new shortcut fetches the current icon.
  icons: z.array(
    z.strictObject({
      src: z
        .string()
        .regex(
          /^\/api\/brand\/icon\/(?:icon-192|icon-512|icon-512-maskable)(?:\?v=[0-9a-f]{20})?$/,
        ),
      sizes: z.enum(['192x192', '512x512']),
      type: z.literal('image/png'),
      purpose: z.enum(['any', 'maskable']),
    }),
  ),
});
export type PortalPublicPackage = z.infer<typeof portalPublicPackageSchema>;
export type PortalPublicPackageList = z.infer<typeof portalPublicPackageListSchema>;
export type PortalPublicHome = z.infer<typeof portalPublicHomeSchema>;
export type PortalPublicManifest = z.infer<typeof portalPublicManifestSchema>;

export const portalPublicBranchSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  address: z.string().nullable(),
  publicPhoneE164: z.string().nullable(),
  zaloUrl: z.url().nullable(),
});
export const portalPublicBranchListSchema = z.strictObject({
  branches: z.array(portalPublicBranchSchema),
});
export const portalPublicServiceSummarySchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  category: z.string().nullable(),
  durationMinutes: z.int().positive(),
  imageUrl: z.url().nullable(),
  referencePriceVnd: z.int().nonnegative().optional(),
});
export const portalPublicBranchDetailSchema = portalPublicBranchSchema.extend({
  openingHours: z.array(
    z.strictObject({
      weekday: z.int().min(1).max(7),
      opensAt: z.string().regex(/^\d{2}:\d{2}$/),
      closesAt: z.string().regex(/^\d{2}:\d{2}$/),
    }),
  ),
  closures: z.array(z.strictObject({ date: z.iso.date() })),
  services: z.array(portalPublicServiceSummarySchema),
});
export const portalPublicServiceListSchema = z.strictObject({
  services: z.array(portalPublicServiceSummarySchema),
});
export const portalPublicServiceDetailSchema = portalPublicServiceSummarySchema.extend({
  publicDescription: z.string().nullable(),
  branches: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
});
export const portalPublicPackageSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  imageUrl: z.url().nullable(),
  referencePriceVnd: z.int().nonnegative().optional(),
  items: z
    .array(
      z.strictObject({
        serviceName: z.string(),
        sessionsIncluded: z.int().min(1).max(100).nullable(),
      }),
    )
    .min(1)
    .max(PACKAGE_ITEMS_MAX),
});
export const portalPublicPackageListSchema = z.strictObject({
  packages: z.array(portalPublicPackageSchema),
});
// Retail products the spa chose to show; no stock, cost, code or buy action.
export const portalPublicProductSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  category: z.string().nullable(),
  unit: z.string(),
  description: z.string().nullable(),
  imageUrl: z.url().nullable(),
  referencePriceVnd: z.int().nonnegative().optional(),
});
export const portalPublicProductListSchema = z.strictObject({
  products: z.array(portalPublicProductSchema),
});
// Tenant and performer hints are ignored. IDs are resolved as concealed 404s after the gate.
export const portalPublicSlotsQuerySchema = z.object({
  branch: z.string(),
  service: z.string(),
  date: z.iso.date(),
});
export const portalPublicSlotsSchema = z.strictObject({
  slots: z.array(z.strictObject({ startsAt: z.iso.datetime(), endsAt: z.iso.datetime() })),
  startMode: z.enum(START_MODES),
  exactStartAllowed: z.boolean(),
  slotStepMinutes: z.int().positive(),
});
