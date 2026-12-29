// S3-10a; US-CUS-01/04: list phones are always masked, independent of full-phone permission.
import { z } from 'zod';
import { E164_PHONE_PATTERN, isWellFormedText } from './auth.ts';
import type { ErrorCode } from './errors.ts';
import { INBOX_CONVERSATION_STATUSES } from './inbox.ts';
import { MASKED_PHONE } from './me.ts';
import { avatarViewUrlSchema } from './zalo-avatar.ts';

// S15-15e: zalo_sync = created from a Zalo friend list; never a new-customer campaign source.
export const CUSTOMER_SOURCES = [
  'zalo',
  'manual',
  'booking',
  'import',
  'zalo_sync',
  'customer_app',
] as const;
export const CUSTOMER_TIERS = ['new', 'loyal', 'vip'] as const;
export const CUSTOMER_STAGES = ['consulting', 'booked', 'in_treatment', 'dormant'] as const;
export const CUSTOMER_GENDERS = ['male', 'female', 'other', 'unknown'] as const;
export const CUSTOMER_TAG_COLORS = [
  'rose',
  'amber',
  'emerald',
  'sky',
  'violet',
  'slate',
  'orange',
  'teal',
] as const;
export const CUSTOMER_ASSIGNEE_KINDS = ['sale', 'technician', 'doctor'] as const;
export const CUSTOMER_PAGE_DEFAULT = 30;
export const CUSTOMER_PAGE_MAX = 50;
export const CUSTOMER_SEARCH_MIN = 2;
export const CUSTOMER_SEARCH_MAX = 100;
export const CUSTOMER_TAG_FILTER_MAX = 10;
const uuid = z.uuid().transform((id) => id.toLowerCase());
const q = z
  .string()
  .trim()
  .refine((s) => isWellFormedText(s) && !s.includes('\u0000'))
  .regex(/^.{2,100}$/su);
export const customerListQuerySchema = z.strictObject({
  q: q.optional(),
  tagId: z
    .union([uuid.transform((id) => [id]), z.array(uuid).max(CUSTOMER_TAG_FILTER_MAX)])
    .transform((ids) => [...new Set(ids)])
    .optional(),
  source: z.enum(CUSTOMER_SOURCES).optional(),
  tier: z.enum(CUSTOMER_TIERS).optional(),
  stage: z.enum(CUSTOMER_STAGES).optional(),
  assigneeUserId: uuid.optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(CUSTOMER_PAGE_MAX).default(CUSTOMER_PAGE_DEFAULT),
});
export type CustomerListQuery = z.infer<typeof customerListQuerySchema>;
export const customerTagRefSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(40),
  color: z.enum(CUSTOMER_TAG_COLORS),
});
export const customerListItemSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().nullable(),
  /** The name part of `name` without the customer code (initials of the list avatar). */
  avatarName: z.string().nullable(),
  phone: z
    .string()
    .regex(/^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$/)
    .nullable(),
  avatarUrl: avatarViewUrlSchema,
  tags: z.array(customerTagRefSchema),
  source: z.enum(CUSTOMER_SOURCES),
  tier: z.enum(CUSTOMER_TIERS),
  stage: z.enum(CUSTOMER_STAGES),
  createdAt: z.iso.datetime(),
  saleAssignees: z.array(z.strictObject({ userId: z.uuid(), name: z.string() })),
});
export type CustomerListItem = z.infer<typeof customerListItemSchema>;
export const customerListSchema = z.strictObject({
  items: z.array(customerListItemSchema).max(CUSTOMER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
export type CustomerList = z.infer<typeof customerListSchema>;

/** S18-07a: the segment editor resolves up to 200 saved customer ids in one request. */
export const CUSTOMER_LOOKUP_MAX = 200;
export const customerLookupBodySchema = z.strictObject({
  ids: z
    .array(uuid)
    .min(1)
    .max(CUSTOMER_LOOKUP_MAX)
    .refine((a) => new Set(a).size === a.length, 'duplicate values'),
});
export const customerLookupItemSchema = customerListItemSchema.pick({
  id: true,
  name: true,
  phone: true,
});
export const customerLookupSchema = z.strictObject({
  items: z.array(customerLookupItemSchema).max(CUSTOMER_LOOKUP_MAX),
});
export type CustomerLookup = z.infer<typeof customerLookupSchema>;

/** S7-15a: closed XLSX export columns; phone is always masked in the export. */
export const CUSTOMER_EXPORT_FIELDS = [
  'name',
  'phone',
  'tags',
  'tier',
  'stage',
  'source',
  'created_at',
  'assignees',
] as const;

const sortedUniqueIds = (ids: string[]) => [...new Set(ids)].sort();
export const customerExportRequestSchema = z.strictObject({
  tagId: z
    .union([uuid.transform((id) => [id]), z.array(uuid).max(CUSTOMER_TAG_FILTER_MAX)])
    .transform(sortedUniqueIds)
    .optional(),
  source: z.enum(CUSTOMER_SOURCES).optional(),
  tier: z.enum(CUSTOMER_TIERS).optional(),
  stage: z.enum(CUSTOMER_STAGES).optional(),
  assigneeUserId: uuid.optional(),
  branchIds: z.array(uuid).min(1).max(200).transform(sortedUniqueIds).optional(),
});
export type CustomerExportRequest = z.infer<typeof customerExportRequestSchema>;

export const customerExportStatusSchema = z.strictObject({
  id: uuid,
  status: z.enum(['pending', 'running', 'ready', 'failed', 'expired']),
  format: z.literal('xlsx'),
  rowCount: z.int().min(0).max(20_000),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  fileExpiresAt: z.iso.datetime().nullable(),
  failureCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .nullable(),
});
export type CustomerExportStatus = z.infer<typeof customerExportStatusSchema>;

export const customerExportDownloadSchema = z.strictObject({
  url: z.url(),
  expiresAt: z.iso.datetime(),
});
export type CustomerExportDownload = z.infer<typeof customerExportDownloadSchema>;

// S3-10b; US-CUS-02/04: the profile masks every phone; full numbers only from the audited reveal.
const maskedPhone = customerListItemSchema.shape.phone.unwrap();
export const customerDetailSchema = z.strictObject({
  id: z.uuid(),
  mergedFromId: z.uuid().nullable(),
  version: z.number().int().min(1),
  fullName: z.string().nullable(),
  displayName: z.string().nullable(),
  /** Zalo friend alias (tên gợi nhớ), synced from the account's Zalo contact alias list. */
  nickname: z.string().nullable(),
  /** Nullable staff-entered customer code. */
  customerCode: z.string().nullable(),
  phone: maskedPhone.nullable(),
  avatarUrl: avatarViewUrlSchema,
  birthDate: z.iso.date().nullable(),
  gender: z.enum(CUSTOMER_GENDERS),
  address: z.string().nullable(),
  source: z.enum(CUSTOMER_SOURCES),
  tier: z.enum(CUSTOMER_TIERS),
  stage: z.enum(CUSTOMER_STAGES),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  optedOut: z.boolean(),
  optedOutAt: z.iso.datetime().nullable(),
  optOutSource: z.enum(['customer_keyword', 'staff']).nullable(),
  assignees: z
    .array(
      z.strictObject({ userId: z.uuid(), name: z.string(), kind: z.enum(CUSTOMER_ASSIGNEE_KINDS) }),
    )
    .max(50),
  tags: z.array(customerTagRefSchema.extend({ archived: z.boolean() })).max(100),
  customFields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .refine((fields) => Object.keys(fields).length <= 30),
  identities: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('zalo'),
          id: z.uuid(),
          channelAccountId: z.uuid(),
          channelAccountName: z.string().nullable(),
          zaloName: z.string().nullable(),
        }),
        z.strictObject({ kind: z.literal('phone'), id: z.uuid(), phone: maskedPhone }),
      ]),
    )
    .max(50),
  conversations: z
    .array(
      z.strictObject({
        id: z.uuid(),
        branchId: z.uuid(),
        channelAccountId: z.uuid(),
        status: z.enum(INBOX_CONVERSATION_STATUSES),
        lastMessageAt: z.iso.datetime(),
      }),
    )
    .max(50),
  /** Display only: the server checks customer.edit again on every write. */
  canEdit: z.boolean(),
  /** Display only: the reveal route checks customer.phone.full again. */
  canRevealPhone: z.boolean(),
});
export type CustomerDetail = z.infer<typeof customerDetailSchema>;
export const customerPhoneRevealBodySchema = z.strictObject({});
export const customerPhoneRevealSchema = z.strictObject({
  customerId: z.uuid(),
  phones: z
    .array(z.strictObject({ identityId: z.uuid(), value: z.string().regex(E164_PHONE_PATTERN) }))
    .max(20),
});
export type CustomerPhoneReveal = z.infer<typeof customerPhoneRevealSchema>;

// S3-10d; US-CUS-02/03: profile edit (optimistic `version`) and manual creation. Never the Zalo
// name, the primary branch, a phone (S3-11a) or the source on edit; never a tier, stage or custom
// value on create. A rejected value is never echoed.
/** Business error codes of the customer profile writes (same strings as customer-settings.ts). */
export const CUSTOMER_ERROR_CODES = {
  /** 409: the customer was merged into another profile; reload. */
  CUSTOMER_MERGED: 'CUSTOMER_MERGED',
  /** 409 edit: the profile changed since the caller read it. */
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  /** 409 create: the phone already belongs to a customer of this spa (no id returned). */
  PHONE_EXISTS: 'PHONE_EXISTS',
  /** 409: a customer already has five phone identities. */
  PHONE_LIMIT_REACHED: 'PHONE_LIMIT_REACHED',
  /** 400 edit: a custom field value does not match its definition (never echoed). */
  CUSTOM_FIELD_INVALID: 'CUSTOM_FIELD_INVALID',
  /** 422 merge (S3-11e): no recorded phone duplicate links the pair (never a Zalo id). */
  MERGE_NOT_DUPLICATE: 'MERGE_NOT_DUPLICATE',
  /** 422 merge (S3-11e): the pair spans branches customer.edit does not all cover. */
  MERGE_CROSS_BRANCH: 'MERGE_CROSS_BRANCH',
} as const satisfies Record<string, ErrorCode>;
export type CustomerErrorCode = (typeof CUSTOMER_ERROR_CODES)[keyof typeof CUSTOMER_ERROR_CODES];

const codePoints = (s: string) => [...s].length;
const wellFormedText = z
  .string()
  .refine((s) => isWellFormedText(s) && !s.includes('\u0000'), 'NUL or lone surrogate')
  .transform((s) => s.trim());
const fullName = wellFormedText.refine((s) => codePoints(s) >= 1 && codePoints(s) <= 200);
/** Trimmed, at most 50 code points; blank or null is null. */
export const CUSTOMER_CODE_MAX = 50;
// The code is shown unmasked, so it must not be a way to store a phone (invariant 7). Only a whole
// Vietnamese number counts: a dated code such as KH-2026-000123 stays valid.
// Any run of punctuation or spaces may separate the digits; landlines (2...) have one digit more.
const PHONE_IN_CODE =
  /(?<!\d)(?:(?:\+|00)?84|0)[^\p{L}\p{N}]*(?:[35789](?:[^\p{L}\p{N}]*\d){8}|2(?:[^\p{L}\p{N}]*\d){9})(?!\d)/u;
export const customerCodeHasPhone = (code: string) => PHONE_IN_CODE.test(code);
const customerCode = z
  .union([
    wellFormedText.refine((s) => codePoints(s) <= CUSTOMER_CODE_MAX && !customerCodeHasPhone(s)),
    z.null(),
  ])
  .transform((s) => (s === null || s === '' ? null : s));
/** Display priority for a customer name: Zalo alias > Zalo display name > spa-entered full name. */
export function customerDisplayName(customer: {
  nickname?: string | null;
  displayName?: string | null;
  fullName?: string | null;
}): string | null {
  for (const value of [customer.nickname, customer.displayName, customer.fullName]) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}
/** S35-01: the one name rule of the staff lists. `mask` covers the name part, never the code. */
export function customerListName(
  customer: {
    nickname?: string | null;
    fullName?: string | null;
    displayName?: string | null;
    customerCode?: string | null;
  },
  mask: (text: string) => string = (text) => text,
): { label: string | null; baseName: string | null } {
  const clean = (v?: string | null) => v?.trim() || null;
  const nickname = clean(customer.nickname);
  const raw = nickname ?? clean(customer.fullName) ?? clean(customer.displayName);
  const baseName = raw === null ? null : mask(raw);
  const code = nickname === null ? clean(customer.customerCode) : null;
  const label = code === null ? baseName : baseName === null ? code : `${code} - ${baseName}`;
  return { label, baseName };
}
/** Trimmed, at most 500 code points; blank is null. */
const address = z
  .union([wellFormedText.refine((s) => codePoints(s) <= 500), z.null()])
  .transform((s) => (s === null || s === '' ? null : s));
/** Today in Asia/Ho_Chi_Minh, YYYY-MM-DD. */
const todayInVietnam = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
const birthDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => {
    const at = new Date(`${d}T00:00:00.000Z`);
    return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === d;
  })
  .refine((d) => d >= '1900-01-01' && d <= todayInVietnam())
  .nullable();
/** Same shape as customFieldValuesSchema (customer-settings.ts imports this module, so it cannot
 * be imported back): key pattern, at most 30 keys, scalar or null (null removes the key). */
const customFieldValues = z
  .record(
    z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
    z.union([z.string(), z.number(), z.boolean(), z.null()]),
  )
  .refine((values) => Object.keys(values).length <= 30, 'too many keys');
const gender = z.enum(CUSTOMER_GENDERS);
export const updateCustomerBodySchema = z
  .strictObject({
    version: z.int().min(1),
    fullName: fullName.optional(),
    customerCode: customerCode.optional(),
    birthDate: birthDate.optional(),
    gender: gender.optional(),
    address: address.optional(),
    tier: z.enum(CUSTOMER_TIERS).optional(),
    stage: z.enum(CUSTOMER_STAGES).optional(),
    customFields: customFieldValues.optional(),
  })
  .refine(
    (body) => Object.entries(body).some(([key, value]) => key !== 'version' && value !== undefined),
    'nothing to change',
  );
export type UpdateCustomerBody = z.infer<typeof updateCustomerBodySchema>;
export const createCustomerBodySchema = z.strictObject({
  fullName,
  /** Optional customer code (trimmed; blank/null is stored as null). */
  customerCode: customerCode.optional(),
  /** As typed; the API normalizes it to E.164 (an invalid number: 400). */
  phone: z.string().min(1).max(32).optional(),
  gender: gender.optional(),
  birthDate: birthDate.optional(),
  address: address.optional(),
});
export type CreateCustomerBody = z.infer<typeof createCustomerBodySchema>;

/** S3-11b: staff may edit phone identities only; Zalo identities remain account-scoped. */
export const CUSTOMER_PHONE_MAX = 5;
export const customerPhoneBodySchema = z.strictObject({ phone: z.string().trim().min(1).max(32) });
export type CustomerPhoneBody = z.infer<typeof customerPhoneBodySchema>;

/** S3-11e: `:id` is kept and the merged profile follows it; answers customerDetailSchema. */
export const mergeCustomerBodySchema = z.strictObject({
  mergedCustomerId: uuid,
  keptVersion: z.int().min(1),
  mergedVersion: z.int().min(1),
});
export type MergeCustomerBody = z.infer<typeof mergeCustomerBodySchema>;

/** S6-06c: staff opt-out / opt-in (reason is a closed code, never free text); both answer
 * customerDetailSchema. */
export const customerOptOutBodySchema = z.strictObject({
  reasonCode: z.enum(['customer_request']),
});
export type CustomerOptOutBody = z.infer<typeof customerOptOutBodySchema>;
export const customerOptInBodySchema = z.strictObject({
  reasonCode: z.enum(['customer_request', 'entered_by_mistake']),
});
export type CustomerOptInBody = z.infer<typeof customerOptInBodySchema>;

/** S3-11f: recorded phone duplicates (claim of one, phone held by the other), both sides in
 * customer.view; newest first, no cursor. Phones always masked; never a blind index or Zalo uid. */
export const CUSTOMER_DUPLICATES_MAX = 50;
export const customerDuplicatesQuerySchema = z.strictObject({ customerId: uuid.optional() });
export type CustomerDuplicatesQuery = z.infer<typeof customerDuplicatesQuerySchema>;
export const customerDuplicateSideSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().nullable(),
  phone: maskedPhone.nullable(),
  version: z.int().min(1),
});
export type CustomerDuplicateSide = z.infer<typeof customerDuplicateSideSchema>;
export const customerDuplicateSchema = z.strictObject({
  reason: z.literal('phone'),
  customers: z.tuple([customerDuplicateSideSchema, customerDuplicateSideSchema]),
});
export type CustomerDuplicate = z.infer<typeof customerDuplicateSchema>;
export const customerDuplicateListSchema = z.strictObject({
  items: z.array(customerDuplicateSchema).max(CUSTOMER_DUPLICATES_MAX),
});
export type CustomerDuplicateList = z.infer<typeof customerDuplicateListSchema>;

// S7-14 import: a fixed-column XLSX template, a preview, then a confirmed background job. Every
// response carries ids, counts, closed codes and at most a masked phone (preview only): never a
// name, phone, branch or tag value read from the file.
/** Template columns, in this order (no Zalo ID, note, consent, opt-out or assignee column). */
export const CUSTOMER_IMPORT_HEADERS = [
  'Họ tên',
  'SĐT',
  'Ngày sinh',
  'Giới tính',
  'Nhãn',
  'Cơ sở chính',
] as const;
/** Per-row rejection codes; `phone_exists` is decided against the database, the rest in memory. */
export const CUSTOMER_IMPORT_ROW_ERRORS = [
  'name_required',
  'name_invalid',
  'phone_invalid',
  'phone_exists',
  'phone_duplicate_file',
  'birth_date_invalid',
  'gender_invalid',
  'tag_unknown',
  'branch_required',
  'branch_invalid',
] as const;
export type CustomerImportRowError = (typeof CUSTOMER_IMPORT_ROW_ERRORS)[number];
/** Same values as the customer_imports.status CHECK (migration 0073). */
export const CUSTOMER_IMPORT_STATUSES = [
  'previewed',
  'running',
  'completed',
  'failed',
  'expired',
] as const;
export type CustomerImportStatusValue = (typeof CUSTOMER_IMPORT_STATUSES)[number];
/** Business error codes of the import routes (kept apart from CUSTOMER_ERROR_CODES). */
export const CUSTOMER_IMPORT_ERROR_CODES = {
  /** 400: not a readable workbook with the template headers, or over the size/row limits. */
  IMPORT_FILE_INVALID: 'IMPORT_FILE_INVALID',
  /** 409: another import of this spa is being previewed or run. */
  IMPORT_IN_PROGRESS: 'IMPORT_IN_PROGRESS',
  /** 429: too many imports in the window. */
  IMPORT_LIMIT: 'IMPORT_LIMIT',
  /** 410: the uploaded file expired before confirmation. */
  IMPORT_EXPIRED: 'IMPORT_EXPIRED',
  /** 409: the row was decided meanwhile, or the chosen customer is no longer a candidate. */
  IMPORT_ROW_CHANGED: 'IMPORT_ROW_CHANGED',
} as const satisfies Record<string, ErrorCode>;
export type CustomerImportErrorCode =
  (typeof CUSTOMER_IMPORT_ERROR_CODES)[keyof typeof CUSTOMER_IMPORT_ERROR_CODES];

const importCount = z.int().min(0);
/**
 * `row` is the real sheet row number (header = 1). The 5,000 limit counts data rows only, and
 * blank rows may sit between them, so any row of a sheet (up to 1,048,576) is possible.
 */
const importRow = z.int().min(2).max(1_048_576);
const importRowCode = z.enum(CUSTOMER_IMPORT_ROW_ERRORS);
export const customerImportRowErrorSchema = z
  .strictObject({
    row: importRow,
    code: importRowCode,
    /** Preview only, on `phone_exists` only, exactly what maskPhone produces (`09xx xxx 123`). */
    phoneMasked: z.string().regex(MASKED_PHONE).optional(),
  })
  .refine((value) => value.phoneMasked === undefined || value.code === 'phone_exists', {
    path: ['phoneMasked'],
    message: 'phoneMasked is only allowed on phone_exists',
  });
export type CustomerImportRowErrorItem = z.infer<typeof customerImportRowErrorSchema>;
const IMPORT_ERRORS_MAX = 500;
/** POST answer: the preview of an uploaded file, before anything is written. */
export const customerImportPreviewSchema = z.strictObject({
  id: z.uuid(),
  status: z.literal('previewed'),
  rowCount: importCount,
  valid: importCount,
  duplicate: importCount,
  invalid: importCount,
  errors: z.array(customerImportRowErrorSchema).max(IMPORT_ERRORS_MAX),
  fileExpiresAt: z.iso.datetime(),
});
export type CustomerImportPreview = z.infer<typeof customerImportPreviewSchema>;
/** GET and confirm answer; row errors carry no phone, even masked. */
export const customerImportStatusSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(CUSTOMER_IMPORT_STATUSES),
  rowCount: importCount,
  preview: z.strictObject({ valid: importCount, duplicate: importCount, invalid: importCount }),
  processedRows: importCount,
  created: importCount,
  duplicate: importCount,
  invalid: importCount,
  errors: z.array(z.strictObject({ row: importRow, code: importRowCode })).max(IMPORT_ERRORS_MAX),
  failureCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .nullable(),
  createdAt: z.iso.datetime(),
  confirmedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  fileExpiresAt: z.iso.datetime(),
});
export type CustomerImportStatus = z.infer<typeof customerImportStatusSchema>;
