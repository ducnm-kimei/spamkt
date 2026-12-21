import { z } from 'zod';
import { consentTextVersionSchema } from './customer-clinical.ts';
import { LOGO_CONTENT_TYPES } from './api-contracts.ts';

export const PORTAL_ASSET_KINDS = ['logo', 'cover'] as const;
export type PortalAssetKind = (typeof PORTAL_ASSET_KINDS)[number];
export const PORTAL_ASSET_MAX_BYTES = { logo: 2 * 1024 * 1024, cover: 3 * 1024 * 1024 } as const;
export const portalAssetUploadRequestSchema = z.strictObject({
  kind: z.enum(PORTAL_ASSET_KINDS),
  contentType: z.enum(LOGO_CONTENT_TYPES),
});
export const portalAssetUploadSchema = z.object({
  url: z.url(),
  fields: z.record(z.string(), z.string()),
  uploadKey: z.string(),
  expiresAt: z.iso.datetime(),
});
export const portalAssetAssociateSchema = z.strictObject({
  kind: z.enum(PORTAL_ASSET_KINDS),
  uploadKey: z.string().max(200),
  version: z.int().min(1),
});
export const portalAssetRemoveSchema = z.strictObject({
  kind: z.enum(PORTAL_ASSET_KINDS),
  version: z.int().min(1),
});

export const PORTAL_ERROR_CODES = {
  PORTAL_DISABLED: 'PORTAL_DISABLED',
  PORTAL_UNAVAILABLE: 'PORTAL_UNAVAILABLE',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  PORTAL_SENDER_INVALID: 'PORTAL_SENDER_INVALID',
  PORTAL_SETTINGS_NOT_SAVED: 'PORTAL_SETTINGS_NOT_SAVED',
  PORTAL_ASSET_INVALID: 'PORTAL_ASSET_INVALID',
  PORTAL_ASSET_NOT_UPLOADED: 'PORTAL_ASSET_NOT_UPLOADED',
  INVALID_PHONE: 'INVALID_PHONE',
  START_NOT_ON_STEP: 'START_NOT_ON_STEP',
  SLOT_TAKEN: 'SLOT_TAKEN',
  TOO_MANY_PENDING: 'TOO_MANY_PENDING',
  HOLD_EXPIRED: 'HOLD_EXPIRED',
} as const;
export const PORTAL_DEFAULT_PRIMARY_COLOR = '#b6457f';
export const PORTAL_AA_MIN_CONTRAST = 4.5;

const rgbOf = (hex: string) =>
  [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255);
const luminance = (hex: string) =>
  rgbOf(hex).reduce(
    (sum, c, i) =>
      sum +
      [0.2126, 0.7152, 0.0722][i]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4),
    0,
  );

/** WCAG 2 relative luminance contrast for six-digit hex colours. */
export function contrastRatio(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Preserve hue/saturation, lowering HSL lightness by 0.01 until white text reaches AA. */
export function darkenForWhiteText(hex: string): { color: string; darkened: boolean } {
  let color = hex.toLowerCase();
  if (contrastRatio(color, '#ffffff') >= PORTAL_AA_MIN_CONTRAST) return { color, darkened: false };
  const [r, g, b] = rgbOf(color) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const lightness = (max + min) / 2;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  const hue =
    delta === 0
      ? 0
      : ((max === r ? (g - b) / delta : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4) +
          6) %
        6;
  for (let step = 1; step <= 100; step += 1) {
    const l = Math.max(0, lightness - step * 0.01);
    const c = (1 - Math.abs(2 * l - 1)) * saturation;
    const x = c * (1 - Math.abs((hue % 2) - 1));
    const m = l - c / 2;
    const rgb =
      hue < 1
        ? [c, x, 0]
        : hue < 2
          ? [x, c, 0]
          : hue < 3
            ? [0, c, x]
            : hue < 4
              ? [0, x, c]
              : hue < 5
                ? [x, 0, c]
                : [c, 0, x];
    color = `#${rgb
      .map((v) =>
        Math.round((v + m) * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')}`;
    if (contrastRatio(color, '#ffffff') >= PORTAL_AA_MIN_CONTRAST) break;
  }
  return { color, darkened: true };
}

export const PORTAL_SETTINGS_FIELDS = [
  'enabled',
  'displayName',
  'intro',
  'primaryColor',
  'showPrices',
  'senderChannelAccountId',
  'visitReminderText',
  'consentTextVersion',
  'termsVersion',
  'clinicalDefaultPhotosVisible',
  'clinicalDefaultNotesVisible',
] as const;
export const PORTAL_OWNER_ONLY_FIELDS = [
  'senderChannelAccountId',
  'clinicalDefaultPhotosVisible',
  'clinicalDefaultNotesVisible',
  'termsVersion',
  'consentTextVersion',
] as const;

const version = z.int().min(0);
const uuid = z.uuid().transform((id) => id.toLowerCase());
const sortOrder = z.int().min(0).max(9999);
const zaloUrl = z
  .string()
  .max(200)
  .regex(/^https:\/\/zalo\.me\/\S+$/)
  .nullable();
export const portalSettingsBodySchema = z.strictObject({
  version,
  enabled: z.boolean(),
  displayName: z.string().trim().min(1).max(80),
  intro: z.string().max(1000).nullable(),
  primaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .transform((hex) => hex.toLowerCase()),
  showPrices: z.boolean(),
  senderChannelAccountId: uuid.nullable(),
  visitReminderText: z.string().max(300).nullable(),
  consentTextVersion: consentTextVersionSchema.nullable(),
  termsVersion: consentTextVersionSchema.nullable(),
  clinicalDefaultPhotosVisible: z.boolean(),
  clinicalDefaultNotesVisible: z.boolean(),
});
export const portalSettingsSchema = portalSettingsBodySchema.extend({
  // Stored labels from earlier settings remain readable; new writes use the shared contract.
  consentTextVersion: z.string().min(1).max(50).nullable(),
  termsVersion: z.string().min(1).max(50).nullable(),
  logoUrl: z.url().nullable(),
  coverUrl: z.url().nullable(),
});
export const portalBranchBodySchema = z.strictObject({
  version,
  published: z.boolean(),
  publicPhone: z.string().max(20).nullable(),
  zaloUrl,
  sortOrder,
});
export const portalBranchPublicationSchema = z.strictObject({
  branchId: uuid,
  name: z.string(),
  version,
  published: z.boolean(),
  publicPhoneE164: z
    .string()
    .regex(/^\+[1-9][0-9]{6,14}$/)
    .nullable(),
  zaloUrl,
  sortOrder,
});
export const portalServiceBodySchema = z.strictObject({
  version,
  published: z.boolean(),
  publicDescription: z.string().max(1000).nullable().optional(),
  sortOrder,
});
export const portalServicePublicationSchema = z.strictObject({
  serviceId: uuid,
  name: z.string(),
  category: z.string().nullable(),
  version,
  published: z.boolean(),
  publicDescription: z.string().max(1000).nullable(),
  sortOrder,
});
export const portalPackageBodySchema = portalServiceBodySchema;
export const portalPackagePublicationSchema = z.strictObject({
  packageId: uuid,
  name: z.string(),
  itemCount: z.int().min(0),
  blockedByArchivedService: z.boolean(),
  version,
  published: z.boolean(),
  publicDescription: z.string().max(1000).nullable(),
  sortOrder,
});
export const portalProductBodySchema = portalServiceBodySchema;
export const portalProductPublicationSchema = z.strictObject({
  productId: uuid,
  name: z.string(),
  category: z.string().nullable(),
  version,
  published: z.boolean(),
  publicDescription: z.string().max(1000).nullable(),
  sortOrder,
});
export const PORTAL_SETTINGS_WARNINGS = ['PRIMARY_COLOR_DARKENED'] as const;
export const portalSettingsViewSchema = z.strictObject({
  settings: portalSettingsSchema,
  branches: z.array(portalBranchPublicationSchema),
  services: z.array(portalServicePublicationSchema),
  packages: z.array(portalPackagePublicationSchema),
  products: z.array(portalProductPublicationSchema),
  warnings: z.array(z.enum(PORTAL_SETTINGS_WARNINGS)),
});
export type PortalSettingsBody = z.infer<typeof portalSettingsBodySchema>;
export type PortalSettings = z.infer<typeof portalSettingsSchema>;
export type PortalBranchBody = z.infer<typeof portalBranchBodySchema>;
export type PortalBranchPublication = z.infer<typeof portalBranchPublicationSchema>;
export type PortalServiceBody = z.infer<typeof portalServiceBodySchema>;
export type PortalServicePublication = z.infer<typeof portalServicePublicationSchema>;
export type PortalPackageBody = z.infer<typeof portalPackageBodySchema>;
export type PortalPackagePublication = z.infer<typeof portalPackagePublicationSchema>;
export type PortalProductBody = z.infer<typeof portalProductBodySchema>;
export type PortalProductPublication = z.infer<typeof portalProductPublicationSchema>;
export type PortalSettingsView = z.infer<typeof portalSettingsViewSchema>;
