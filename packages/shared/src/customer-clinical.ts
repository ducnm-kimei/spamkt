// S3-12b; Q-28 (1a); brainstorm §3.5: the label of the consent text a spa uses for skin/health data.
// Staff record "the customer agreed" stamped with this label. It is a version label, never the text
// itself: a restricted pattern (safe to store in audit, matches the DB CHECK of 1..40 characters).
// The tenant sets and changes it (PATCH /api/tenant, owner-only `tenant.settings`); it cannot be cleared.
import { z } from 'zod';

export const CONSENT_TEXT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const consentTextVersionSchema = z.string().regex(CONSENT_TEXT_VERSION_PATTERN);

/** `settings.clinical.consentTextVersion` when valid; missing or malformed = null (not configured). */
export function effectiveConsentTextVersion(settings: unknown): string | null {
  const parsed = z
    .object({ clinical: z.object({ consentTextVersion: consentTextVersionSchema }) })
    .safeParse(settings);
  return parsed.success ? parsed.data.clinical.consentTextVersion : null;
}
