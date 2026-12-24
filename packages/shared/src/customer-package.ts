// S13-01a: customer service packages and the per-item usage ledger (migration 0108, erd.md §18).
// Contract and derived totals only: no DB or API here.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { billingReasonSchema, MAX_PAYMENT_VND, MAX_UNIT_PRICE_VND } from './customer-billing.ts';

export const CUSTOMER_PACKAGE_STATUSES = ['active', 'completed', 'cancelled', 'expired'] as const;
export const CUSTOMER_PACKAGE_DISPLAY_STATUSES = [
  'active',
  'near_empty',
  'expired',
  'completed',
  'cancelled',
] as const;
/** S31-04: 'expiry' is the closing row of a line: what was forfeited, not a use. S33-01: 'conversion'
 * turns sessions into balance and 'conversion_reversal' gives them back; neither is a use. */
export const CUSTOMER_PACKAGE_USAGE_KINDS = [
  'auto',
  'manual_use',
  'manual_reversal',
  'expiry',
  'conversion',
  'conversion_reversal',
] as const;

export type CustomerPackageStatus = (typeof CUSTOMER_PACKAGE_STATUSES)[number];
export type CustomerPackageDisplayStatus = (typeof CUSTOMER_PACKAGE_DISPLAY_STATUSES)[number];
export type CustomerPackageUsageKind = (typeof CUSTOMER_PACKAGE_USAGE_KINDS)[number];

export const CUSTOMER_PACKAGE_PAGE_DEFAULT = 30;
export const CUSTOMER_PACKAGE_PAGE_MAX = 50;
export const PACKAGE_ITEMS_MAX = 5;
export const CUSTOM_PACKAGE_ITEMS_MAX = 10;
export const PACKAGE_SESSIONS_MAX = 100;
/** S31-03: a 'time' package has no session cap on its lines and always has a validity. */
export const PACKAGE_KINDS = ['sessions', 'time'] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];
export const PACKAGE_VALID_DAYS_MAX = 3650;
export const CUSTOMER_PACKAGE_TEMPLATE_LIST_MAX = 300;

export const CUSTOMER_PACKAGE_ERROR_CODES = {
  PACKAGE_IN_USE: 'PACKAGE_IN_USE',
  PACKAGE_PRICED: 'PACKAGE_PRICED',
  PACKAGE_EXHAUSTED: 'PACKAGE_EXHAUSTED',
  PACKAGE_NOT_ACTIVE: 'PACKAGE_NOT_ACTIVE',
  PACKAGE_USAGE_ALREADY_REVERSED: 'PACKAGE_USAGE_ALREADY_REVERSED',
  PACKAGE_USAGE_NOT_REVERSIBLE: 'PACKAGE_USAGE_NOT_REVERSIBLE',
  PACKAGE_NOT_CONVERTIBLE: 'PACKAGE_NOT_CONVERTIBLE',
  PACKAGE_SESSIONS_INSUFFICIENT: 'PACKAGE_SESSIONS_INSUFFICIENT',
  PACKAGE_CONVERSION_BALANCE_USED: 'PACKAGE_CONVERSION_BALANCE_USED',
  PACKAGE_ORDER_UNPAID: 'PACKAGE_ORDER_UNPAID',
  PACKAGE_SERVICE_UNAVAILABLE: 'PACKAGE_SERVICE_UNAVAILABLE',
  BRANCH_UNAVAILABLE: 'BRANCH_UNAVAILABLE',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const;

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

const title = lengthBetween(1, 120);
const internalNote = lengthBetween(0, 500).transform((s) => (s === '' ? null : s));
const referencePriceVnd = z.int().min(0).max(MAX_PAYMENT_VND);
const version = z.int().min(1);
const itemFields = {
  serviceId: uuid,
  // S31-03: null is a line of a 'time' package (no session cap).
  sessionsIncluded: z.int().min(1).max(PACKAGE_SESSIONS_MAX).nullable(),
};
const itemList = <T extends z.ZodType<{ serviceId: string }>>(item: T) =>
  z
    .array(item)
    .min(1)
    .max(CUSTOM_PACKAGE_ITEMS_MAX)
    .refine(
      (list) => new Set(list.map((line) => line.serviceId)).size === list.length,
      'duplicate service',
    );
// S31-01: only a new custom package takes a line price (package-sales); an edit never does.
const createItems = itemList(
  z.strictObject({ ...itemFields, priceVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND).optional() }),
);
const updateItems = itemList(z.strictObject(itemFields));

const fields = {
  title,
  branchId: uuid.nullable().optional(),
  expiresOn: z.iso.date().nullable().optional(),
  referencePriceVnd: referencePriceVnd.nullable().optional(),
  internalNote: internalNote.nullable().optional(),
  items: createItems,
};

// S25-07: `catalogPackageId` copies an active catalogue package as a snapshot; own title, items
// and price then override the template's.
export const createCustomerPackageBodySchema = z
  .strictObject({
    ...fields,
    title: title.optional(),
    items: createItems.optional(),
    catalogPackageId: uuid.optional(),
    // S31-03: a custom package only; a template brings its own kind and validity.
    kind: z.enum(PACKAGE_KINDS).optional(),
    validDays: z.int().min(1).max(PACKAGE_VALID_DAYS_MAX).nullable().optional(),
  })
  .refine(
    (body) =>
      body.catalogPackageId !== undefined || (body.title !== undefined && body.items !== undefined),
    'title and items are required without a template',
  )
  .refine(
    (body) =>
      body.catalogPackageId === undefined ||
      body.items === undefined ||
      (body.items.length <= PACKAGE_ITEMS_MAX &&
        body.items.every((item) => item.priceVnd === undefined)),
    'a template takes fewer lines and no line price',
  )
  // With a template the kind is only known from the database: the repository checks the lines.
  .refine((body) => {
    if (body.catalogPackageId !== undefined)
      return body.kind === undefined && body.validDays === undefined;
    const lines = body.items ?? [];
    if (body.kind === 'time')
      return (
        typeof body.validDays === 'number' &&
        body.expiresOn == null &&
        lines.every((line) => line.sessionsIncluded === null)
      );
    return (
      (typeof body.validDays !== 'number' || body.expiresOn == null) &&
      lines.every((line) => line.sessionsIncluded !== null)
    );
  }, 'kind, validity and lines do not fit');
export const updateCustomerPackageBodySchema = z
  .strictObject({
    ...fields,
    title: title.optional(),
    items: updateItems.optional(),
    version,
  })
  .refine(
    (body) => Object.keys(fields).some((key) => body[key as keyof typeof fields] !== undefined),
    'nothing to change',
  );
export const cancelCustomerPackageBodySchema = z.strictObject({
  reason: billingReasonSchema,
  version,
});
export const useCustomerPackageBodySchema = z.strictObject({
  itemId: uuid,
  reason: billingReasonSchema,
});
export const reverseCustomerPackageUsageBodySchema = z.strictObject({
  reason: billingReasonSchema,
});
/** S33-01: sessions of one line turned into balance, at a value per session the spa types (V10). */
export const convertCustomerPackageBodySchema = z
  .strictObject({
    branchId: uuid,
    itemId: uuid,
    sessions: z.int().min(1).max(PACKAGE_SESSIONS_MAX),
    valuePerSessionVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND),
    reason: billingReasonSchema,
    version,
  })
  .refine(
    (body) => body.sessions * body.valuePerSessionVnd <= MAX_PAYMENT_VND,
    'the converted value is too large',
  );
export const reverseCustomerPackageConversionBodySchema = z.strictObject({
  reason: billingReasonSchema,
});
export const customerPackageListQuerySchema = z.strictObject({
  cursor: z.string().max(200).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(CUSTOMER_PACKAGE_PAGE_MAX)
    .default(CUSTOMER_PACKAGE_PAGE_DEFAULT),
});

export const customerPackageItemSchema = z.strictObject({
  id: z.uuid(),
  serviceId: z.uuid(),
  serviceName: z.string(),
  sessionsIncluded: z.int().min(1).nullable(),
  used: z.int().min(0),
  remaining: z.int().min(0).nullable(),
  priceVnd: z.int().min(0).nullable(),
});
export const customerPackageSchema = z.strictObject({
  id: z.uuid(),
  title: z.string(),
  kind: z.enum(PACKAGE_KINDS),
  validDays: z.int().min(1).nullable(),
  branchId: z.uuid().nullable(),
  branchName: z.string().nullable(),
  expiresOn: z.iso.date().nullable(),
  referencePriceVnd: z.int().min(0).nullable(),
  internalNote: z.string().nullable(),
  status: z.enum(CUSTOMER_PACKAGE_STATUSES),
  displayStatus: z.enum(CUSTOMER_PACKAGE_DISPLAY_STATUSES),
  cancelReason: z.string().nullable(),
  version: z.int(),
  createdBy: z.uuid(),
  createdByName: z.string().nullable(),
  createdAt: z.iso.datetime(),
  totalSessions: z.int().min(0).nullable(),
  usedSessions: z.int().min(0),
  remainingSessions: z.int().min(0).nullable(),
  nearEmpty: z.boolean(),
  items: z.array(customerPackageItemSchema),
});
export const customerPackageTemplateItemSchema = z.strictObject({
  serviceId: z.uuid(),
  serviceName: z.string(),
  sessionsIncluded: z.int().min(1).max(PACKAGE_SESSIONS_MAX).nullable(),
});
export const customerPackageTemplateSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  referencePriceVnd: z.int().min(0).nullable(),
  kind: z.enum(PACKAGE_KINDS),
  validDays: z.int().min(1).nullable(),
  items: z.array(customerPackageTemplateItemSchema).min(1).max(PACKAGE_ITEMS_MAX),
});
export const customerPackageTemplateListSchema = z.strictObject({
  items: z.array(customerPackageTemplateSchema).max(CUSTOMER_PACKAGE_TEMPLATE_LIST_MAX),
});
export const customerPackageListSchema = z.strictObject({
  items: z.array(customerPackageSchema).max(CUSTOMER_PACKAGE_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
export const customerPackageUsageSchema = z.strictObject({
  id: z.uuid(),
  itemId: z.uuid(),
  serviceName: z.string(),
  kind: z.enum(CUSTOMER_PACKAGE_USAGE_KINDS),
  /** Sessions forfeited by an 'expiry' row, converted by a 'conversion' row or given back by a
   * 'conversion_reversal' row; null on every other kind. */
  sessions: z.int().min(0).max(PACKAGE_SESSIONS_MAX).nullable(),
  /** Balance a 'conversion' row granted (0 without a grant, unchanged once undone); null on every
   * other kind. */
  balanceVnd: z.int().min(0).nullable(),
  appointmentId: z.uuid().nullable(),
  reversesUsageId: z.uuid().nullable(),
  reversed: z.boolean(),
  reason: z.string().nullable(),
  actorUserId: z.uuid().nullable(),
  actorName: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export const customerPackageUsageListSchema = z.strictObject({
  items: z.array(customerPackageUsageSchema).max(CUSTOMER_PACKAGE_PAGE_MAX),
  nextCursor: z.string().nullable(),
});

export type CreateCustomerPackageBody = z.infer<typeof createCustomerPackageBodySchema>;
export type UpdateCustomerPackageBody = z.infer<typeof updateCustomerPackageBodySchema>;
export type ConvertCustomerPackageBody = z.infer<typeof convertCustomerPackageBodySchema>;
export type ReverseCustomerPackageConversionBody = z.infer<
  typeof reverseCustomerPackageConversionBodySchema
>;
export type CustomerPackageItem = z.infer<typeof customerPackageItemSchema>;
export type CustomerPackage = z.infer<typeof customerPackageSchema>;
export type CustomerPackageTemplate = z.infer<typeof customerPackageTemplateSchema>;
export type CustomerPackageTemplateList = z.infer<typeof customerPackageTemplateListSchema>;
export type CustomerPackageList = z.infer<typeof customerPackageListSchema>;
export type CustomerPackageUsage = z.infer<typeof customerPackageUsageSchema>;
export type CustomerPackageUsageList = z.infer<typeof customerPackageUsageListSchema>;

export interface CustomerPackageSummary {
  totalSessions: number | null;
  usedSessions: number;
  remainingSessions: number | null;
  nearEmpty: boolean;
  displayStatus: CustomerPackageDisplayStatus;
}

/** Totals over the item lines; `expiresOn` and `vnToday` are Vietnam calendar days (YYYY-MM-DD).
 * Display precedence: cancelled > completed > expired > near_empty (total remaining <= 1) > active.
 * A 'time' package has no total or remaining sessions and is never near empty. `expired` is what
 * the expiry of a line forfeited (S31-04) and `converted` what was turned into balance (S33-01):
 * neither used nor remaining. */
export function summarizeCustomerPackage(input: {
  kind: PackageKind;
  status: CustomerPackageStatus;
  expiresOn: string | null;
  vnToday: string;
  items: readonly {
    sessionsIncluded: number | null;
    used: number;
    expired?: number;
    converted?: number;
  }[];
}): CustomerPackageSummary {
  let included = 0;
  let usedSessions = 0;
  let forfeited = 0;
  let converted = 0;
  for (const item of input.items) {
    included += item.sessionsIncluded ?? 0;
    usedSessions += item.used;
    forfeited += item.expired ?? 0;
    converted += item.converted ?? 0;
  }
  const totalSessions = input.kind === 'time' ? null : included;
  const remainingSessions =
    totalSessions === null ? null : totalSessions - usedSessions - forfeited - converted;
  const expired = input.expiresOn !== null && input.expiresOn < input.vnToday;
  const nearEmpty =
    input.status === 'active' && !expired && remainingSessions !== null && remainingSessions <= 1;
  const displayStatus =
    input.status !== 'active'
      ? input.status
      : expired
        ? 'expired'
        : nearEmpty
          ? 'near_empty'
          : 'active';
  return { totalSessions, usedSessions, remainingSessions, nearEmpty, displayStatus };
}

export const PACKAGE_EXPIRING_SOON_DAYS = 7;

/** Days before the last usable day at which a package is marked for a reminder (S31-06). */
export const PACKAGE_EXPIRING_MARKS = [7, 1] as const;
export type PackageExpiringMark = (typeof PACKAGE_EXPIRING_MARKS)[number];
/** Days before the last usable day in which each reminder may be recorded (one day of grace). */
export const PACKAGE_EXPIRING_WINDOWS: Readonly<
  Record<PackageExpiringMark, { min: number; max: number }>
> = { 7: { min: 6, max: 7 }, 1: { min: 0, max: 1 } };

/** Calendar days from `vnToday` to `expiresOn` (both YYYY-MM-DD); negative once past. */
export function daysUntilExpiry(expiresOn: string, vnToday: string): number {
  const utc = (day: string) => {
    const [y = 0, m = 0, d = 0] = day.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return (utc(expiresOn) - utc(vnToday)) / 86_400_000;
}

export function isExpiringSoon(
  input: { expiresOn: string | null; displayStatus: CustomerPackageDisplayStatus },
  vnToday: string,
): boolean {
  if (input.displayStatus !== 'active' && input.displayStatus !== 'near_empty') return false;
  if (input.expiresOn === null) return false;
  const days = daysUntilExpiry(input.expiresOn, vnToday);
  return days >= 0 && days <= PACKAGE_EXPIRING_SOON_DAYS;
}

// S31-01: a custom package (no catalogue package) is priced per line: sum of the lines minus the
// discount. Null when the lines, the discount or the subtotal are out of range.
export function priceCustomPackage(
  prices: readonly number[],
  discountVnd: number,
): { subtotalVnd: number; totalVnd: number } | null {
  const isAmount = (n: number) => Number.isInteger(n) && n >= 0;
  if (prices.length < 1 || prices.length > CUSTOM_PACKAGE_ITEMS_MAX) return null;
  if (!prices.every(isAmount) || !isAmount(discountVnd)) return null;
  const subtotalVnd = prices.reduce((sum, price) => sum + price, 0);
  if (subtotalVnd > MAX_UNIT_PRICE_VND || discountVnd > subtotalVnd) return null;
  return { subtotalVnd, totalVnd: subtotalVnd - discountVnd };
}

/** S33-01: the value per session to suggest when a line is turned into balance: the line's own
 * price per session, else the reference price over every session of the package, rounded down.
 * Line prices are before the discount: when every line has a price and the reference price is
 * below their sum, the line only counts for its share of the reference price, so the suggestion
 * is never more than the customer paid. Null without a price or a session count. Only a
 * suggestion: the server does not enforce it. */
export function suggestedSessionValueVnd(
  pkg: Pick<CustomerPackage, 'referencePriceVnd' | 'totalSessions' | 'items'>,
  itemId: string,
): number | null {
  const item = pkg.items.find((line) => line.id === itemId);
  if (!item || item.sessionsIncluded === null) return null;
  const reference = pkg.referencePriceVnd;
  const price = item.priceVnd ?? reference;
  const sessions = item.priceVnd === null ? pkg.totalSessions : item.sessionsIncluded;
  if (price === null || !sessions) return null;
  let value = Math.floor(price / sessions);
  if (reference !== null && pkg.items.every((line) => line.priceVnd !== null)) {
    const sum = pkg.items.reduce((total, line) => total + (line.priceVnd ?? 0), 0);
    if (reference < sum) {
      // BigInt: price * reference can exceed Number.MAX_SAFE_INTEGER.
      value = Number((BigInt(price) * BigInt(reference)) / (BigInt(sum) * BigInt(sessions)));
    }
  }
  return Math.min(value, MAX_UNIT_PRICE_VND);
}
