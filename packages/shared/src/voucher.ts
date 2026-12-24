// S32-04 P2: the voucher catalogue (migration 0131, erd.md): contracts only. A voucher is a prepaid
// template: the customer pays `salePriceVnd` and later receives `faceValueVnd` on the ledger (V1).
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { MAX_UNIT_PRICE_VND } from './customer-billing.ts';

export const VOUCHER_STATUSES = ['active', 'archived'] as const;
export type VoucherStatus = (typeof VOUCHER_STATUSES)[number];

export const VOUCHER_NAME_MAX = 120;
/** Active vouchers per tenant. */
export const VOUCHER_MAX = 100;
/** One list answer carries every voucher of the tenant (active and archived). */
export const VOUCHER_LIST_MAX = 300;
export const VOUCHER_VALID_DAYS_MAX = 3650;

export const VOUCHER_ERROR_CODES = {
  VOUCHER_NAME_TAKEN: 'VOUCHER_NAME_TAKEN',
  VOUCHER_ARCHIVED: 'VOUCHER_ARCHIVED',
  VOUCHER_LIMIT_REACHED: 'VOUCHER_LIMIT_REACHED',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const;
export type VoucherErrorCode = (typeof VOUCHER_ERROR_CODES)[keyof typeof VOUCHER_ERROR_CODES];

export const VOUCHER_WARNINGS = ['SALE_PRICE_ABOVE_FACE_VALUE'] as const;
export type VoucherWarning = (typeof VOUCHER_WARNINGS)[number];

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
const name = lengthBetween(1, VOUCHER_NAME_MAX);
const amountVnd = z.int().min(1).max(MAX_UNIT_PRICE_VND);
const validDays = z.int().min(1).max(VOUCHER_VALID_DAYS_MAX);
const sortOrder = z
  .int()
  .min(-INT32_MAX - 1)
  .max(INT32_MAX);
const version = z.int().min(1).max(INT32_MAX);

/** Selling above the face value is allowed but flagged: the customer pays more than they receive. */
export function voucherWarnings(faceValueVnd: number, salePriceVnd: number): VoucherWarning[] {
  return salePriceVnd > faceValueVnd ? ['SALE_PRICE_ABOVE_FACE_VALUE'] : [];
}

export const voucherCreateSchema = z.strictObject({
  name,
  faceValueVnd: amountVnd,
  salePriceVnd: amountVnd,
  validDays: validDays.nullable().optional(),
  sortOrder: sortOrder.optional(),
});
export type VoucherCreate = z.infer<typeof voucherCreateSchema>;

/**
 * PATCH: any subset of the fields, or a status change (archive, restore) on its own; `version` is
 * the optimistic lock.
 */
export const voucherUpdateSchema = z
  .strictObject({
    name: name.optional(),
    faceValueVnd: amountVnd.optional(),
    salePriceVnd: amountVnd.optional(),
    validDays: validDays.nullable().optional(),
    sortOrder: sortOrder.optional(),
    status: z.enum(VOUCHER_STATUSES).optional(),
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
export type VoucherUpdate = z.infer<typeof voucherUpdateSchema>;

export const voucherSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  faceValueVnd: z.int().min(1),
  salePriceVnd: z.int().min(1),
  validDays: z.int().min(1).nullable(),
  sortOrder: z.int(),
  status: z.enum(VOUCHER_STATUSES),
  version: z.int().min(1),
  updatedAt: z.iso.datetime(),
  warnings: z.array(z.enum(VOUCHER_WARNINGS)),
});
export const voucherListSchema = z.strictObject({
  items: z.array(voucherSchema).max(VOUCHER_LIST_MAX),
});
export type Voucher = z.infer<typeof voucherSchema>;
export type VoucherList = z.infer<typeof voucherListSchema>;

/** S32-06: what a seller picks from: active vouchers only, without status, order or version. */
export const voucherOptionSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  faceValueVnd: z.int().min(1),
  salePriceVnd: z.int().min(1),
  validDays: z.int().min(1).nullable(),
});
export const voucherOptionListSchema = z.strictObject({
  items: z.array(voucherOptionSchema).max(VOUCHER_LIST_MAX),
});
export type VoucherOption = z.infer<typeof voucherOptionSchema>;
export type VoucherOptionList = z.infer<typeof voucherOptionListSchema>;
