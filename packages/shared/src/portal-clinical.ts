// S13-04a: the portal customer's own consent to see their clinical data (kind portal_clinical_view).
// Pure zod, shared by the API and the customer web. A grant is stamped with the tenant's current
// consent text label (never the text itself); a withdrawal needs no version (the API stamps the
// version that was granted). Clinical content never appears here.
import { z } from 'zod';
import {
  CLINICAL_NOTE_KINDS,
  CLINICAL_PHOTO_KINDS,
  CONSENT_STATUSES,
  CONSENT_TEXT_VERSION_PATTERN,
  clinicalMetricsValueSchema,
  consentTextVersionSchema,
} from './customer-clinical.ts';
import type { ErrorCode } from './errors.ts';

export const PORTAL_CLINICAL_ERROR_CODES = {
  /** 409: the label the customer saw is no longer the tenant's current consent text label. */
  CONSENT_TEXT_CHANGED: 'CONSENT_TEXT_CHANGED',
} as const satisfies Record<string, ErrorCode>;

/** The label a tenant that never set `consent_text_version` falls back to for the portal consent. */
export const PORTAL_CONSENT_DEFAULT_TEXT_VERSION = 'system-v1';

/** POST /portal/me/consents: grant on the label the customer saw, or withdraw. */
export const portalConsentBodySchema = z.discriminatedUnion('status', [
  z.strictObject({
    kind: z.literal('portal_clinical_view'),
    status: z.literal('granted'),
    textVersion: consentTextVersionSchema,
  }),
  z.strictObject({
    kind: z.literal('portal_clinical_view'),
    status: z.literal('withdrawn'),
  }),
]);
export type PortalConsentBody = z.infer<typeof portalConsentBodySchema>;

export const portalConsentsSchema = z.strictObject({
  /** The customer's newest portal_clinical_view consent; null when they never answered. */
  portalClinicalView: z
    .strictObject({
      status: z.enum(CONSENT_STATUSES),
      textVersion: consentTextVersionSchema,
      recordedAt: z.iso.datetime(),
    })
    .nullable(),
  /** The newest clinical_data consent (recorded by staff) is granted. */
  clinicalDataGranted: z.boolean(),
  /** Both consents are granted: the customer may see their clinical data. */
  clinicalViewAllowed: z.boolean(),
  /** The label a grant must carry now; null when the tenant's stored label is malformed. */
  currentTextVersion: consentTextVersionSchema.nullable(),
});
export type PortalConsents = z.infer<typeof portalConsentsSchema>;

/** The tenant's stored label as the portal consent label: unset -> the default, malformed -> null. */
export function portalConsentTextVersion(stored: string | null): string | null {
  if (stored === null) return PORTAL_CONSENT_DEFAULT_TEXT_VERSION;
  return CONSENT_TEXT_VERSION_PATTERN.test(stored) ? stored : null;
}

/** Caps of GET /portal/me/packages/:id/clinical: bound the read, the signing and the audit ids. */
export const PORTAL_CLINICAL_LIMITS = {
  sessions: 100,
  notes: 50,
  photos: 100,
  metrics: 50,
} as const;

/**
 * S13-04b: a package's clinical view for the signed-in customer: their skin profile and, per package
 * session, metrics, notes and photos the clinic marked `customer`. Nothing else crosses: no
 * visibility, staff, branch, customer id, version, storage key or size.
 */
export const portalClinicalViewSchema = z.strictObject({
  packageId: z.uuid(),
  profile: z
    .strictObject({
      skinCondition: z.string().nullable(),
      allergies: z.string().nullable(),
      contraindications: z.string().nullable(),
      updatedAt: z.iso.datetime(),
    })
    .nullable(),
  sessions: z
    .array(
      z.strictObject({
        appointmentId: z.uuid(),
        startsAt: z.iso.datetime(),
        metrics: clinicalMetricsValueSchema.nullable(),
        notes: z.array(
          z.strictObject({
            id: z.uuid(),
            kind: z.enum(CLINICAL_NOTE_KINDS),
            body: z.string(),
            createdAt: z.iso.datetime(),
          }),
        ),
        photos: z.array(
          z.strictObject({
            id: z.uuid(),
            kind: z.enum(CLINICAL_PHOTO_KINDS),
            takenOn: z.iso.date().nullable(),
            createdAt: z.iso.datetime(),
            /** A signed read URL valid for at most 300 seconds. */
            url: z.url(),
            expiresAt: z.iso.datetime(),
          }),
        ),
      }),
    )
    .max(PORTAL_CLINICAL_LIMITS.sessions),
});
export type PortalClinicalView = z.infer<typeof portalClinicalViewSchema>;
