// Match import (customer-import-match-spec.md; Q-66): fills customers that already exist (made from
// Zalo) from the spa's own list. A row is matched by code, phone or a unique name, never created.
import { z } from 'zod';
import { CUSTOMER_IMPORT_STATUSES } from './customers.ts';
import { MASKED_PHONE } from './me.ts';

/** Template columns, in this order. */
export const CUSTOMER_MATCH_HEADERS = [
  'Mã KH',
  'Họ tên',
  'SĐT',
  'Địa chỉ',
  'Ngày sinh',
  'Giới tính',
] as const;
/** Extra last column of the unmatched download; an upload may keep it, its text is ignored. */
export const CUSTOMER_MATCH_REASON_HEADER = 'Lý do';

export const CUSTOMER_MATCH_OUTCOMES = ['matched', 'unmatched'] as const;
export type CustomerMatchOutcome = (typeof CUSTOMER_MATCH_OUTCOMES)[number];
/** What matched a row, in decision order. */
export const CUSTOMER_MATCH_KINDS = ['phone_name', 'code_name', 'unique_name'] as const;
export type CustomerMatchKind = (typeof CUSTOMER_MATCH_KINDS)[number];
/** Why a row was not matched; same values as the customer_import_rows CHECK (migration 0143). */
export const CUSTOMER_MATCH_REASONS = [
  'not_found',
  'name_many',
  'name_conflict',
  'name_duplicate_in_file',
  'duplicate_in_file',
  'name_mismatch',
  'code_many',
  'phone_many',
  'code_phone_conflict',
  'customer_claimed_twice',
  'name_only',
  'row_invalid',
  'changed',
] as const;
export type CustomerMatchReason = (typeof CUSTOMER_MATCH_REASONS)[number];
export const CUSTOMER_MATCH_WARNINGS = ['phone_invalid', 'field_invalid', 'phone_taken'] as const;
export type CustomerMatchWarning = (typeof CUSTOMER_MATCH_WARNINGS)[number];
/** Customer fields an import may fill (names only are stored and audited). */
export const CUSTOMER_MATCH_FIELDS = [
  'customer_code',
  'full_name',
  'phone',
  'address',
  'birth_date',
  'gender',
] as const;
export type CustomerMatchField = (typeof CUSTOMER_MATCH_FIELDS)[number];

const count = z.int().min(0);
/** Rows per reason; a reason with no row is absent. */
const reasonCounts = z.partialRecord(z.enum(CUSTOMER_MATCH_REASONS), count);
const kindCounts = z.partialRecord(z.enum(CUSTOMER_MATCH_KINDS), count);

/** Preview, status and confirm answer: counts and codes only. */
export const customerMatchImportSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(CUSTOMER_IMPORT_STATUSES),
  rowCount: count,
  processedRows: count,
  matched: count,
  /** Matched rows already written to their customer. */
  applied: count,
  unmatched: count,
  matchedBy: kindCounts,
  reasons: reasonCounts,
  failureCode: z.string().nullable(),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  fileExpiresAt: z.iso.datetime(),
  /** False once the uploaded file is deleted: names and downloads are gone. */
  fileAvailable: z.boolean(),
});
export type CustomerMatchImport = z.infer<typeof customerMatchImportSchema>;

export const CUSTOMER_MATCH_PAGE_SIZE = 50;
export const customerMatchRowSchema = z.strictObject({
  row: z.int().min(2),
  outcome: z.enum(CUSTOMER_MATCH_OUTCOMES),
  matchedBy: z.enum(CUSTOMER_MATCH_KINDS).nullable(),
  reason: z.enum(CUSTOMER_MATCH_REASONS).nullable(),
  /** From the file; null once it is deleted. Any phone inside is masked. */
  code: z.string().nullable(),
  name: z.string().nullable(),
  phoneMasked: z.string().regex(MASKED_PHONE).nullable(),
  /** The matched customer, or the suggested one of an unmatched row. */
  customer: z.strictObject({ id: z.uuid(), name: z.string().nullable() }).nullable(),
  filled: z.array(z.enum(CUSTOMER_MATCH_FIELDS)),
  kept: z.array(z.enum(CUSTOMER_MATCH_FIELDS)),
  warning: z.enum(CUSTOMER_MATCH_WARNINGS).nullable(),
});
export const customerMatchRowsQuerySchema = z.strictObject({
  outcome: z.enum(CUSTOMER_MATCH_OUTCOMES),
  reason: z.enum(CUSTOMER_MATCH_REASONS).optional(),
  matchedBy: z.enum(CUSTOMER_MATCH_KINDS).optional(),
  /** The last sheet row already shown. */
  cursor: z.coerce.number().int().min(1).max(1_048_576).optional(),
});
export type CustomerMatchRowsQuery = z.infer<typeof customerMatchRowsQuerySchema>;
export type CustomerMatchRow = z.infer<typeof customerMatchRowSchema>;
export const customerMatchRowsSchema = z.strictObject({
  items: z.array(customerMatchRowSchema).max(CUSTOMER_MATCH_PAGE_SIZE),
  nextCursor: z.int().nullable(),
});
export type CustomerMatchRows = z.infer<typeof customerMatchRowsSchema>;
