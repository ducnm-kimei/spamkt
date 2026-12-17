// S3-12b; Q-28 (1a); brainstorm §3.5: the label of the consent text a spa uses for skin/health data.
// Staff record "the customer agreed" stamped with this label. It is a version label, never the text
// itself: a restricted pattern (safe to store in audit, matches the DB CHECK of 1..40 characters).
// The tenant sets and changes it (PATCH /api/tenant, owner-only `tenant.settings`); it cannot be cleared.
// S3-12c (brainstorm §3.6, §3.7): the clinical error codes and the closed lists of the consent and
// clinical contracts (audit entries, routes); codes and labels only, never clinical content.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import type { ErrorCode } from './errors.ts';

export const CLINICAL_ERROR_CODES = {
  /** 409: no effective (latest, granted) clinical_data consent on the customer's merge lineage. */
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  /** 409 record consent: the tenant has not set its consent text version yet. */
  CONSENT_TEXT_NOT_CONFIGURED: 'CONSENT_TEXT_NOT_CONFIGURED',
  /** 409 record consent: already granted on this version, or withdrawing what is not granted. */
  CONSENT_UNCHANGED: 'CONSENT_UNCHANGED',
  /** 409 profile edit: the clinical profile changed since the caller read it. */
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  /** 409 photo: the customer's merge lineage already holds the maximum number of photos. */
  PHOTO_LIMIT_REACHED: 'PHOTO_LIMIT_REACHED',
  /** 409 photo confirm: nothing was uploaded under the upload id (or it expired). */
  PHOTO_NOT_UPLOADED: 'PHOTO_NOT_UPLOADED',
  /** 415 photo confirm: the uploaded bytes are not an accepted image (checked by content). */
  PHOTO_INVALID: 'PHOTO_INVALID',
  /** 409 session metrics (S13-03): the appointment has not been checked in yet. */
  SESSION_NOT_STARTED: 'SESSION_NOT_STARTED',
} as const satisfies Record<string, ErrorCode>;
export type ClinicalErrorCode = (typeof CLINICAL_ERROR_CODES)[keyof typeof CLINICAL_ERROR_CODES];

/** consents.status (migration 0046 CHECK); the effective consent is the latest row. */
export const CONSENT_STATUSES = ['granted', 'withdrawn'] as const;
/** consents.method (migration 0046 CHECK); staff record `staff_attested` (Q-28 (1a)). */
export const CONSENT_METHODS = ['staff_attested', 'customer_link', 'paper'] as const;
/** The encrypted clinical profile fields, by name (audit `fields`, never their values). */
export const CLINICAL_PROFILE_FIELDS = [
  'skin_condition',
  'allergies',
  'contraindications',
] as const;
/** What one audited clinical read shows (customer.clinical_viewed `sections`). */
export const CLINICAL_SECTIONS = ['profile', 'notes', 'photos', 'photo', 'metrics'] as const;

// S13-03a: per-session metrics and per-item visibility to the customer (customer_clinical_session_metrics,
// customer_clinical_visibility; migration 0109). Values are encrypted at rest and never audited.
/** customer_clinical_visibility.item_kind (migration 0109 CHECK). */
export const CLINICAL_ITEM_KINDS = ['note', 'photo'] as const;
/** customer_clinical_visibility.visibility; no row means `internal`. */
export const CLINICAL_VISIBILITIES = ['customer', 'internal'] as const;
export const PIGMENT_LEVELS = ['low', 'medium', 'high'] as const;
/** Appointment statuses whose session accepts metrics. */
export const CLINICAL_SESSION_STATUSES = ['checked_in', 'in_progress', 'completed'] as const;
/** Most metrics rows answered for one customer. */
export const CLINICAL_METRICS_MAX = 50;
/** What a new item defaults to when staff record it (the stored default of a missing row stays internal). */
export const CLINICAL_DEFAULT_VISIBILITY = { photos: true, notes: false } as const;

export const CONSENT_TEXT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const consentTextVersionSchema = z.string().regex(CONSENT_TEXT_VERSION_PATTERN);

/** `settings.clinical.consentTextVersion` when valid; missing or malformed = null (not configured). */
export function effectiveConsentTextVersion(settings: unknown): string | null {
  const parsed = z
    .object({ clinical: z.object({ consentTextVersion: consentTextVersionSchema }) })
    .safeParse(settings);
  return parsed.success ? parsed.data.clinical.consentTextVersion : null;
}

// S3-12d (Q-28 (1a)+(3a), brainstorm §3.4): GET/POST /customers/:id/consents. Recording is
// append-only: a withdrawal is a new row; method is always staff_attested, recorded_by the caller.
export const CONSENT_HISTORY_MAX = 50;
/** POST body: the status to record and the branch it is recorded at (covered by the writer). */
export const consentRecordBodySchema = z.strictObject({
  status: z.enum(CONSENT_STATUSES),
  branchId: z.uuid(),
});
export type ConsentRecordBody = z.infer<typeof consentRecordBodySchema>;
export const consentEntrySchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(CONSENT_STATUSES),
  textVersion: consentTextVersionSchema,
  method: z.enum(CONSENT_METHODS),
  branchId: z.uuid(),
  /** The staff member who recorded it; name phone-masked. */
  recordedBy: z.strictObject({ id: z.uuid(), name: z.string().nullable() }),
  recordedAt: z.iso.datetime(),
});
export type ConsentEntry = z.infer<typeof consentEntrySchema>;
/** The clinical_data consents of a kept customer's merge lineage, newest first; `effective` is the
 * newest (in force only when granted). */
export const customerConsentsSchema = z.strictObject({
  customerId: z.uuid(),
  effective: consentEntrySchema.nullable(),
  currentTextVersion: consentTextVersionSchema.nullable(),
  history: z.array(consentEntrySchema).max(CONSENT_HISTORY_MAX),
});
export type CustomerConsents = z.infer<typeof customerConsentsSchema>;

// S3-12e (Q-28 (3a), brainstorm §3.2, §3.7-3.11; erd.md decisions 29, 31): GET /customers/:id/clinical
// and GET /customers/:id/clinical/notes, the only answers that carry clinical text; every one is
// audited (customer.clinical_viewed). Photo metadata never names an object key or a URL.
/** Longest clinical text (profile field or note), in code points (≤ 16 000 bytes of UTF-8). */
export const CLINICAL_TEXT_MAX = 4000;
export const CLINICAL_NOTES_PAGE = 20;
/** Photo rows answered for a lineage (50 per customer; a lineage can hold more). */
export const CLINICAL_PHOTOS_LIST_MAX = 100;
export const CLINICAL_NOTE_KINDS = ['doctor_note', 'session_note'] as const;
export const CLINICAL_PHOTO_KINDS = ['before', 'after'] as const;
const clinicalText = z.string().refine((t) => t !== '' && [...t].length <= CLINICAL_TEXT_MAX);
/** A staff member as answered; name phone-masked, null when unknown. */
const staffSchema = z.strictObject({ id: z.uuid(), name: z.string().nullable() });
export const clinicalProfileSchema = z.strictObject({
  id: z.uuid(),
  customerId: z.uuid(),
  version: z.int().min(1),
  skinCondition: clinicalText.nullable(),
  allergies: clinicalText.nullable(),
  contraindications: clinicalText.nullable(),
  updatedBy: staffSchema,
  updatedAt: z.iso.datetime(),
});
export type ClinicalProfile = z.infer<typeof clinicalProfileSchema>;
export const clinicalNoteSchema = z.strictObject({
  id: z.uuid(),
  customerId: z.uuid(),
  kind: z.enum(CLINICAL_NOTE_KINDS),
  body: clinicalText,
  branchId: z.uuid(),
  author: staffSchema,
  /** The appointment session it belongs to; null for a note not linked to one. */
  appointmentId: z.uuid().nullable(),
  /** Shown to the customer in the app or kept internal (no row = internal). */
  visibility: z.enum(CLINICAL_VISIBILITIES),
  createdAt: z.iso.datetime(),
});
export type ClinicalNote = z.infer<typeof clinicalNoteSchema>;
/** Photo metadata only: no object key, no URL. */
export const clinicalPhotoMetaSchema = z.strictObject({
  id: z.uuid(),
  customerId: z.uuid(),
  kind: z.enum(CLINICAL_PHOTO_KINDS),
  mimeType: z.string(),
  sizeBytes: z.int().min(1),
  takenOn: z.iso.date().nullable(),
  uploadedBy: staffSchema,
  appointmentId: z.uuid().nullable(),
  visibility: z.enum(CLINICAL_VISIBILITIES),
  createdAt: z.iso.datetime(),
});
export type ClinicalPhotoMeta = z.infer<typeof clinicalPhotoMetaSchema>;
/** What is encrypted into metrics_enc (S13-03a). */
export const clinicalMetricsValueSchema = z.strictObject({
  skinScore: z.int().min(0).max(100),
  pigmentLevel: z.enum(PIGMENT_LEVELS),
});
export type ClinicalMetricsValue = z.infer<typeof clinicalMetricsValueSchema>;
/** One appointment's session metrics, decrypted (S13-03b). */
export const clinicalMetricsSchema = clinicalMetricsValueSchema.extend({
  id: z.uuid(),
  customerId: z.uuid(),
  appointmentId: z.uuid(),
  version: z.int().min(1),
  updatedBy: staffSchema,
  updatedAt: z.iso.datetime(),
});
export type ClinicalMetrics = z.infer<typeof clinicalMetricsSchema>;
/** The clinical record of a kept customer and its merge lineage, behind a granted consent. */
export const customerClinicalSchema = z.strictObject({
  customerId: z.uuid(),
  consent: consentEntrySchema,
  /** The kept customer's own profile; merged customers' ones are read-only. */
  profile: clinicalProfileSchema.nullable(),
  mergedProfiles: z.array(clinicalProfileSchema),
  notes: z.array(clinicalNoteSchema).max(CLINICAL_NOTES_PAGE),
  notesNextCursor: z.string().nullable(),
  photos: z.array(clinicalPhotoMetaSchema).max(CLINICAL_PHOTOS_LIST_MAX),
  metrics: z.array(clinicalMetricsSchema).max(CLINICAL_METRICS_MAX),
});
export type CustomerClinical = z.infer<typeof customerClinicalSchema>;
export const clinicalNotesPageSchema = z.strictObject({
  items: z.array(clinicalNoteSchema).max(CLINICAL_NOTES_PAGE),
  nextCursor: z.string().nullable(),
});
export type ClinicalNotesPage = z.infer<typeof clinicalNotesPageSchema>;
export const clinicalNotesQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(200).optional(),
});
export type ClinicalNotesQuery = z.infer<typeof clinicalNotesQuerySchema>;

// S3-12f (brainstorm §3.8, §3.9): PATCH /customers/:id/clinical/profile and POST
// /customers/:id/clinical/notes. Text is trimmed, without NUL or a lone surrogate, 1..CLINICAL_TEXT_MAX
// code points; a profile field sent null is cleared, one not sent is kept. Write answers carry ids
// and instants only, never clinical text.
const clinicalTextInput = z
  .string()
  .refine((s) => isWellFormedText(s) && !s.includes('\u0000'))
  .transform((s) => s.trim())
  .refine((s) => s !== '' && [...s].length <= CLINICAL_TEXT_MAX);
export const clinicalProfilePatchSchema = z
  .strictObject({
    /** The version read (0: no profile yet). */
    version: z.int().min(0).max(2_147_483_647),
    skinCondition: clinicalTextInput.nullable().optional(),
    allergies: clinicalTextInput.nullable().optional(),
    contraindications: clinicalTextInput.nullable().optional(),
  })
  .refine(
    (b) =>
      b.skinCondition !== undefined ||
      b.allergies !== undefined ||
      b.contraindications !== undefined,
  );
export type ClinicalProfilePatch = z.input<typeof clinicalProfilePatchSchema>;
export const clinicalNoteCreateSchema = z.strictObject({
  kind: z.enum(CLINICAL_NOTE_KINDS),
  body: clinicalTextInput,
  /** An active branch the writer's customer.clinical.note scope covers. */
  branchId: z.uuid(),
});
export type ClinicalNoteCreate = z.input<typeof clinicalNoteCreateSchema>;
export const clinicalProfileWriteSchema = z.strictObject({
  id: z.uuid(),
  version: z.int().min(1),
  updatedAt: z.iso.datetime(),
});
export type ClinicalProfileWrite = z.infer<typeof clinicalProfileWriteSchema>;
export const clinicalNoteWriteSchema = z.strictObject({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
});
export type ClinicalNoteWrite = z.infer<typeof clinicalNoteWriteSchema>;

// S3-12h (brainstorm §3.6, §3.10, §3.12; US-CUS-09/10): before/after photos: a presigned POST slot,
// a confirm (bytes checked, metadata removed), signed URLs ≤ 300 s (one audited view each).
/** Photos per customer merge lineage. */
export const CLINICAL_PHOTO_MAX = 50;
export const CLINICAL_PHOTO_MAX_BYTES = 15_728_640;
export const CLINICAL_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/heic'] as const;
const todayInVietnam = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
export const clinicalPhotoUploadRequestSchema = z.strictObject({
  /** Declared only; the confirm decides the type from the bytes. */
  contentType: z.enum(CLINICAL_PHOTO_TYPES),
});
export type ClinicalPhotoUploadRequest = z.infer<typeof clinicalPhotoUploadRequestSchema>;
export const clinicalPhotoUploadSchema = z.strictObject({
  uploadId: z.uuid(),
  url: z.url(),
  fields: z.record(z.string(), z.string()),
  expiresAt: z.iso.datetime(),
});
export type ClinicalPhotoUpload = z.infer<typeof clinicalPhotoUploadSchema>;
export const clinicalPhotoCreateSchema = z.strictObject({
  uploadId: z.uuid(),
  kind: z.enum(CLINICAL_PHOTO_KINDS),
  /** Not after today in Asia/Ho_Chi_Minh. */
  takenOn: z.iso
    .date()
    .refine((d) => d <= todayInVietnam())
    .nullable()
    .optional(),
  /** The session (appointment) the photo belongs to; checked in or later. */
  appointmentId: z.uuid().nullable().optional(),
});
export type ClinicalPhotoCreate = z.input<typeof clinicalPhotoCreateSchema>;
export const clinicalPhotoUrlSchema = z.strictObject({
  photoId: z.uuid(),
  url: z.url(),
  expiresAt: z.iso.datetime(),
});
export type ClinicalPhotoUrl = z.infer<typeof clinicalPhotoUrlSchema>;

// S13-03a: the contract of one session's metrics and of the per-item visibility. The value is what is
// encrypted into metrics_enc; the PUT body adds the optimistic version (0 = first save).
export const clinicalMetricsPutSchema = clinicalMetricsValueSchema.extend({
  version: z.int().min(0).max(2147483647),
});
export type ClinicalMetricsPut = z.infer<typeof clinicalMetricsPutSchema>;
export const clinicalVisibilityPutSchema = z.strictObject({
  itemKind: z.enum(CLINICAL_ITEM_KINDS),
  itemId: z.uuid(),
  visibility: z.enum(CLINICAL_VISIBILITIES),
});
export type ClinicalVisibilityPut = z.infer<typeof clinicalVisibilityPutSchema>;
/** PUT answer: ids, version and instant only, never the values. */
export const clinicalMetricsWriteSchema = z.strictObject({
  id: z.uuid(),
  version: z.int().min(1),
  updatedAt: z.iso.datetime(),
});
export type ClinicalMetricsWrite = z.infer<typeof clinicalMetricsWriteSchema>;
/** PUT visibility answer; `changed` false when the item already had that value (nothing written). */
export const clinicalVisibilityWriteSchema = clinicalVisibilityPutSchema.extend({
  changed: z.boolean(),
});
export type ClinicalVisibilityWrite = z.infer<typeof clinicalVisibilityWriteSchema>;
