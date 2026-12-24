// S13-08a: the service package catalogue (migration 0111, erd.md §18): contracts only, no DB or API.
// A catalogue package is a template; a customer's package (customer-package.ts) is a snapshot of it.
import { z } from 'zod';
import { LOGO_CONTENT_TYPES } from './api-contracts.ts';
import { isWellFormedText } from './auth.ts';
import { MAX_PAYMENT_VND } from './customer-billing.ts';
import {
  PACKAGE_ITEMS_MAX,
  PACKAGE_KINDS,
  PACKAGE_SESSIONS_MAX,
  PACKAGE_VALID_DAYS_MAX,
} from './customer-package.ts';
import { CUSTOMER_IMPORT_STATUSES } from './customers.ts';
import { PORTAL_ASSET_MAX_BYTES } from './portal.ts';

export const SERVICE_PACKAGE_STATUSES = ['active', 'archived'] as const;
export type ServicePackageStatus = (typeof SERVICE_PACKAGE_STATUSES)[number];

/** Package image (S13-08b): at most 3 MB, at least 600 x 400, re-encoded and never resized. */
export const SERVICE_PACKAGE_IMAGE_MAX_BYTES = 3 * 1024 * 1024;
export const SERVICE_PACKAGE_IMAGE_MIN_WIDTH = 600;
export const SERVICE_PACKAGE_IMAGE_MIN_HEIGHT = 400;
/** The same limits for the images of services and products (S28-02). */
export const CATALOG_IMAGE_MAX_BYTES = SERVICE_PACKAGE_IMAGE_MAX_BYTES;
export const CATALOG_IMAGE_MIN_WIDTH = SERVICE_PACKAGE_IMAGE_MIN_WIDTH;
export const CATALOG_IMAGE_MIN_HEIGHT = SERVICE_PACKAGE_IMAGE_MIN_HEIGHT;
/** Byte cap of every portal image kind: logo, cover, package, product and service image. */
export const PORTAL_IMAGE_MAX_BYTES = {
  ...PORTAL_ASSET_MAX_BYTES,
  package: SERVICE_PACKAGE_IMAGE_MAX_BYTES,
  product: CATALOG_IMAGE_MAX_BYTES,
  service: CATALOG_IMAGE_MAX_BYTES,
} as const;
export type PortalImageKind = keyof typeof PORTAL_IMAGE_MAX_BYTES;

/** Active packages per tenant. */
export const SERVICE_PACKAGE_MAX = 100;
export const SERVICE_PACKAGE_ITEMS_MAX = PACKAGE_ITEMS_MAX;
/** One list answer carries every package of the tenant (active and archived). */
export const SERVICE_PACKAGE_LIST_MAX = 300;

/** Template header row of the import file, in order. */
export const SERVICE_PACKAGE_IMPORT_HEADERS = [
  'Tên gói',
  'Mô tả',
  'Giá tham khảo',
  'Tên dịch vụ',
  'Số buổi',
  'Loại gói',
  'Số ngày hiệu lực',
] as const;
export const SERVICE_PACKAGE_IMPORT_ROW_ERRORS = [
  'package_name_invalid',
  'description_too_long',
  'price_invalid',
  'service_not_found',
  'sessions_invalid',
  'service_duplicate',
  'too_many_services',
  'package_field_conflict',
  'package_archived',
  'package_limit',
  'package_skipped',
  'kind_invalid',
  'valid_days_invalid',
] as const;
export type ServicePackageImportRowError = (typeof SERVICE_PACKAGE_IMPORT_ROW_ERRORS)[number];
export const SERVICE_PACKAGE_IMPORT_ERRORS_MAX = 500;
export const SERVICE_PACKAGE_IMPORTS_PER_DAY = 20;

export const SERVICE_PACKAGE_ERROR_CODES = {
  SERVICE_PACKAGE_NAME_TAKEN: 'SERVICE_PACKAGE_NAME_TAKEN',
  SERVICE_PACKAGE_LIMIT_REACHED: 'SERVICE_PACKAGE_LIMIT_REACHED',
  SERVICE_PACKAGE_ARCHIVED: 'SERVICE_PACKAGE_ARCHIVED',
  SERVICE_PACKAGE_SERVICE_INVALID: 'SERVICE_PACKAGE_SERVICE_INVALID',
  SERVICE_PACKAGE_IMAGE_INVALID: 'SERVICE_PACKAGE_IMAGE_INVALID',
  SERVICE_PACKAGE_IMAGE_NOT_UPLOADED: 'SERVICE_PACKAGE_IMAGE_NOT_UPLOADED',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const;
export type ServicePackageErrorCode =
  (typeof SERVICE_PACKAGE_ERROR_CODES)[keyof typeof SERVICE_PACKAGE_ERROR_CODES];

const uuid = z.uuid().transform((id) => id.toLowerCase());
const text = z
  .string()
  .refine((s) => !s.includes('\u0000') && isWellFormedText(s), 'NUL or lone surrogate')
  .transform((s) => s.trim());
// Code points, as PostgreSQL char_length counts them.
const lengthBetween = (min: number, max: number) =>
  text.refine((s) => {
    const length = [...s].length;
    return length >= min && length <= max;
  }, `${min}-${max} characters`);

const INT32_MAX = 2_147_483_647;
const name = lengthBetween(1, 120);
const description = lengthBetween(0, 1000).transform((s) => (s === '' ? null : s));
const referencePriceVnd = z.int().min(0).max(MAX_PAYMENT_VND);
const sortOrder = z
  .int()
  .min(-INT32_MAX - 1)
  .max(INT32_MAX);
const version = z.int().min(1).max(INT32_MAX);
const items = z
  .array(
    z.strictObject({
      serviceId: uuid,
      // null: unlimited, only in a 'time' package.
      sessionsIncluded: z.int().min(1).max(PACKAGE_SESSIONS_MAX).nullable(),
    }),
  )
  .min(1)
  .max(SERVICE_PACKAGE_ITEMS_MAX)
  .refine(
    (list) => new Set(list.map((item) => item.serviceId)).size === list.length,
    'duplicate service',
  );

const validDays = z.int().min(1).max(PACKAGE_VALID_DAYS_MAX).nullable().optional();

const fields = {
  name,
  description: description.nullable().optional(),
  referencePriceVnd: referencePriceVnd.nullable().optional(),
  sortOrder: sortOrder.optional(),
  items,
};

export const servicePackageCreateSchema = z
  .strictObject({ ...fields, kind: z.enum(PACKAGE_KINDS).optional(), validDays })
  .refine(
    (body) =>
      body.kind === 'time'
        ? typeof body.validDays === 'number' &&
          body.items.every((item) => item.sessionsIncluded === null)
        : body.items.every((item) => item.sessionsIncluded !== null),
    'lines or validity do not fit the kind',
  );
export type ServicePackageCreate = z.infer<typeof servicePackageCreateSchema>;

/**
 * PATCH: any subset of the fields, or a status change (archive, restore) on its own; `version` is
 * the optimistic lock. `kind` is set on create only, so lines and validity are checked against the
 * stored kind by the service.
 */
export const servicePackageUpdateSchema = z
  .strictObject({
    name: name.optional(),
    description: fields.description,
    referencePriceVnd: fields.referencePriceVnd,
    sortOrder: fields.sortOrder,
    items: items.optional(),
    validDays,
    status: z.enum(SERVICE_PACKAGE_STATUSES).optional(),
    version,
  })
  .refine(
    (body) => Object.entries(body).some(([key, value]) => key !== 'version' && value !== undefined),
    'nothing to change',
  )
  .refine(
    (body) =>
      body.status === undefined ||
      Object.entries(body).every(
        ([key, value]) => key === 'version' || key === 'status' || value === undefined,
      ),
    'a status change stands alone',
  );
export type ServicePackageUpdate = z.infer<typeof servicePackageUpdateSchema>;

export const servicePackageImageUploadRequestSchema = z.strictObject({
  contentType: z.enum(LOGO_CONTENT_TYPES),
});
/** Upload request of a service or product image (S28-02). */
export const catalogImageUploadRequestSchema = z.strictObject({
  contentType: z.enum(LOGO_CONTENT_TYPES),
});
export const servicePackageImageAssociateSchema = z.strictObject({
  uploadKey: z.string().max(200),
  version,
});
export const servicePackageImageRemoveSchema = z.strictObject({ version });

export const servicePackageItemSchema = z.strictObject({
  serviceId: z.uuid(),
  serviceName: z.string(),
  serviceStatus: z.string(),
  sessionsIncluded: z.int().min(1).nullable(),
});
export const servicePackageSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  referencePriceVnd: z.int().min(0).nullable(),
  sortOrder: z.int(),
  status: z.enum(SERVICE_PACKAGE_STATUSES),
  kind: z.enum(PACKAGE_KINDS),
  validDays: z.int().min(1).nullable(),
  hasImage: z.boolean(),
  imageUrl: z.string().nullable(),
  version: z.int().min(1),
  items: z.array(servicePackageItemSchema).max(SERVICE_PACKAGE_ITEMS_MAX),
  updatedAt: z.iso.datetime(),
});
export const servicePackageListSchema = z.strictObject({
  items: z.array(servicePackageSchema).max(SERVICE_PACKAGE_LIST_MAX),
});
export type ServicePackageItem = z.infer<typeof servicePackageItemSchema>;
export type ServicePackage = z.infer<typeof servicePackageSchema>;
export type ServicePackageList = z.infer<typeof servicePackageListSchema>;

const importCount = z.int().min(0);
// The real sheet row number (header = 1); blank rows may sit between the 5,000 data rows.
const importRow = z.int().min(2).max(1_048_576);
export const servicePackageImportRowErrorSchema = z.strictObject({
  row: importRow,
  code: z.enum(SERVICE_PACKAGE_IMPORT_ROW_ERRORS),
});
export type ServicePackageImportRowErrorItem = z.infer<typeof servicePackageImportRowErrorSchema>;

/** POST answer: the preview of an uploaded file, before anything is written. */
export const servicePackageImportPreviewSchema = z.strictObject({
  id: z.uuid(),
  status: z.literal('previewed'),
  rowCount: importCount,
  valid: importCount,
  duplicate: importCount,
  invalid: importCount,
  errors: z.array(servicePackageImportRowErrorSchema).max(SERVICE_PACKAGE_IMPORT_ERRORS_MAX),
  fileExpiresAt: z.iso.datetime(),
});
export type ServicePackageImportPreview = z.infer<typeof servicePackageImportPreviewSchema>;
/** GET and confirm answer. */
export const servicePackageImportStatusSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(CUSTOMER_IMPORT_STATUSES),
  rowCount: importCount,
  preview: z.strictObject({ valid: importCount, duplicate: importCount, invalid: importCount }),
  processedRows: importCount,
  created: importCount,
  updated: importCount,
  invalid: importCount,
  errors: z.array(servicePackageImportRowErrorSchema).max(SERVICE_PACKAGE_IMPORT_ERRORS_MAX),
  failureCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .nullable(),
  createdAt: z.iso.datetime(),
  confirmedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  fileExpiresAt: z.iso.datetime(),
});
export type ServicePackageImportStatus = z.infer<typeof servicePackageImportStatusSchema>;
