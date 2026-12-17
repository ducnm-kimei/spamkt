// S13-04a: the portal customer's own consent to see their clinical data (kind portal_clinical_view).
// Pure zod, shared by the API and the customer web. A grant is stamped with the tenant's current
// consent text label (never the text itself); a withdrawal needs no version (the API stamps the
// version that was granted). Clinical content never appears here.
import { z } from 'zod';
import {
  CONSENT_STATUSES,
  CONSENT_TEXT_VERSION_PATTERN,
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
