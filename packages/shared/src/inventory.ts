// S8-06; US-INV-02, -04, -06; erd.md §17 (migrations S8-03…S8-05); CLAUDE.md invariant 9.
// Pure inventory rules shared by API and web: document/movement kinds and signs, exact decimal
// unit conversion (BigInt, never float), stocktake difference, norm-set checks and request
// schemas. Every bound mirrors a DB CHECK (never tighter than it, apart from the API caps the ERD
// names). Quantities travel as decimal strings so JSON never turns them into floats.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { MAX_UNIT_PRICE_VND } from './customer-billing.ts';

export const STOCK_DOCUMENT_KINDS = [
  'receipt',
  'sale_issue',
  'sale_return',
  'consumption',
  'transfer',
  'stocktake',
  'disposal',
  'reversal',
] as const;
export type StockDocumentKind = (typeof STOCK_DOCUMENT_KINDS)[number];
export const STOCK_MOVEMENT_KINDS = [
  'receipt',
  'sale_issue',
  'sale_return',
  'consumption',
  'transfer_out',
  'transfer_in',
  'stocktake',
  'disposal',
  'reversal',
] as const;
export type StockMovementKind = (typeof STOCK_MOVEMENT_KINDS)[number];
export const PRODUCT_KIND_CODES = ['retail', 'consumable'] as const;
export const PURCHASE_ORDER_STATUSES = [
  'draft',
  'approved',
  'partially_received',
  'completed',
  'cancelled',
] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];
export const PURCHASE_ORDER_RECEIVABLE = ['approved', 'partially_received'] as const;
export type PurchaseOrderAction = 'approve' | 'cancel' | 'close';
export function purchaseOrderTransition(
  from: PurchaseOrderStatus,
  action: PurchaseOrderAction,
): PurchaseOrderStatus | undefined {
  if (action === 'approve' && from === 'draft') return 'approved';
  if (action === 'cancel' && (from === 'draft' || from === 'approved')) return 'cancelled';
  if (action === 'close' && (from === 'approved' || from === 'partially_received'))
    return 'completed';
  return undefined;
}
export const PURCHASE_ORDER_LINES_MAX = 100;

/** Code prefix of a document kind (`<prefix>-<yyMMdd>-<4 base32>`). */
export const STOCK_DOCUMENT_CODE_PREFIX: Record<StockDocumentKind, string> = {
  receipt: 'PN',
  consumption: 'XT',
  transfer: 'CK',
  stocktake: 'KK',
  disposal: 'HU',
  reversal: 'DP',
  sale_issue: 'XB',
  sale_return: 'TH',
};

export const STOCK_LINES_MAX = 200; // stock_movements.line_no BETWEEN 1 AND 200
export const STOCK_TRANSFER_LINES_MAX = 100; // Each transfer input line writes two ledger rows.
export const NORM_LINES_MAX = 50;
export const PRODUCT_UNITS_MAX = 20; // API cap, the DB has none
export const QUANTITY_SCALE = 3; // numeric(14,3)
export const FACTOR_SCALE = 6; // numeric(14,6)
const QUANTITY_MAX_SCALED = 10n ** 14n - 1n; // 99999999999.999
const FACTOR_MAX_SCALED = 10n ** 14n - 1n; // 99999999.999999

/** Business error codes of the inventory module (errors.ts: modules own their codes). */
export const INVENTORY_ERROR_CODES = {
  PRODUCT_CODE_TAKEN: 'PRODUCT_CODE_TAKEN',
  UNIT_NAME_DUPLICATE: 'UNIT_NAME_DUPLICATE',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  PRODUCT_ARCHIVED: 'PRODUCT_ARCHIVED',
  PRODUCT_IMAGE_INVALID: 'PRODUCT_IMAGE_INVALID',
  PRODUCT_IMAGE_NOT_UPLOADED: 'PRODUCT_IMAGE_NOT_UPLOADED',
  BASE_UNIT_LOCKED: 'BASE_UNIT_LOCKED',
  BRANCH_ARCHIVED: 'BRANCH_ARCHIVED',
  WAREHOUSE_NAME_TAKEN: 'WAREHOUSE_NAME_TAKEN',
  WAREHOUSE_ARCHIVED: 'WAREHOUSE_ARCHIVED',
  INSUFFICIENT_STOCK: 'INSUFFICIENT_STOCK',
  DEFAULT_WAREHOUSE_REQUIRED: 'DEFAULT_WAREHOUSE_REQUIRED',
  PENDING_ISSUE_RESOLVED: 'PENDING_ISSUE_RESOLVED',
  LOT_EXPIRY_MISMATCH: 'LOT_EXPIRY_MISMATCH',
  LOT_CODE_RESERVED: 'LOT_CODE_RESERVED',
  LOT_CODE_TOO_LONG: 'LOT_CODE_TOO_LONG',
  LOT_COST_MISMATCH: 'LOT_COST_MISMATCH',
  SALE_PRICE_CONSUMABLE: 'SALE_PRICE_CONSUMABLE',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  TRANSFER_SAME_WAREHOUSE: 'TRANSFER_SAME_WAREHOUSE',
  WAREHOUSE_NOT_EMPTY: 'WAREHOUSE_NOT_EMPTY',
  REVERSAL_NOT_ALLOWED: 'REVERSAL_NOT_ALLOWED',
  ALREADY_REVERSED: 'ALREADY_REVERSED',
  APPOINTMENT_NOT_IN_SERVICE: 'APPOINTMENT_NOT_IN_SERVICE',
  PRODUCT_NOT_IN_NORM: 'PRODUCT_NOT_IN_NORM',
  NORM_INVALID: 'NORM_INVALID',
  NORM_DUPLICATE_PRODUCT: 'NORM_DUPLICATE_PRODUCT',
  NORM_TOO_MANY_LINES: 'NORM_TOO_MANY_LINES',
  QUANTITY_INVALID: 'QUANTITY_INVALID',
  PURCHASE_ORDER_NOT_EDITABLE: 'PURCHASE_ORDER_NOT_EDITABLE',
  RECEIVE_EXCEEDS_ORDERED: 'RECEIVE_EXCEEDS_ORDERED',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  SECOND_APPROVER_REQUIRED: 'SECOND_APPROVER_REQUIRED',
  SUPPLIER_ARCHIVED: 'SUPPLIER_ARCHIVED',
  EXPIRY_DAYS_INVALID: 'EXPIRY_DAYS_INVALID',
} as const;

export const INVENTORY_SETTINGS_FIELDS = [
  'autoDeductEnabled',
  'expiryAlertDays',
  'requireSecondApprover',
] as const;
export const inventorySettingsSchema = z.strictObject({
  autoDeductEnabled: z.boolean(),
  autoDeductEnabledAt: z.string().nullable(),
  expiryAlertDays: z.number().int(),
  requireSecondApprover: z.boolean(),
  version: z.number().int().min(0),
});
export type InventorySettings = z.infer<typeof inventorySettingsSchema>;
export const inventorySettingsBodySchema = z.strictObject({
  autoDeductEnabled: z.boolean(),
  expiryAlertDays: z.number().int(),
  requireSecondApprover: z.boolean(),
  expectedVersion: z.number().int().min(0),
});
export type InventorySettingsBody = z.infer<typeof inventorySettingsBodySchema>;

/** A kind-specific document code with its calendar date in the application's display timezone. */
export function stockDocumentCode(kind: StockDocumentKind, at: Date, random: Uint8Array): string {
  return datedCode(STOCK_DOCUMENT_CODE_PREFIX[kind], at, random);
}
export function purchaseOrderCode(at: Date, random: Uint8Array): string {
  return datedCode('DH', at, random);
}
function hcmDatePart(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  return `${parts.find((p) => p.type === 'year')!.value}${parts.find((p) => p.type === 'month')!.value}${parts.find((p) => p.type === 'day')!.value}`;
}
/** Six-digit yymmdd date of a timestamp in the application display timezone. */
export function lotDatePart(at: Date): string {
  return hcmDatePart(at);
}
function datedCode(prefix: string, at: Date, random: Uint8Array): string {
  if (random.length < 3) throw new Error('three random bytes are required');
  const date = hcmDatePart(at);
  const bits = (random[0]! << 16) | (random[1]! << 8) | random[2]!;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const suffix = [19, 14, 9, 4].map((shift) => alphabet[(bits >>> shift) & 31]).join('');
  return `${prefix}-${date}-${suffix}`;
}

export type LotCandidate = {
  lotCode: string;
  supplierLotCode: string | null;
  expiryDate: string | null;
  unitCostVnd: number | null;
};
export type ReceiptLotResolution = {
  lotCode: string;
  supplierLotCode: string | null;
  created: boolean;
};
/**
 * Resolve the ledger lot of a receipt line: empty codes get a fresh NB-<yymmdd>-<seq> code;
 * explicit codes merge into an existing lot with the same expiry and cost, otherwise a
 * `<supplier>#<n>` child lot is created. One lot always has one immutable cost and expiry.
 */
export function resolveReceiptLot(input: {
  lotCode: string | null;
  expiryDate: string | null;
  unitCostVnd: number | null;
  candidates: readonly LotCandidate[];
  datePart: string;
}): ReceiptLotResolution {
  const { lotCode, expiryDate, unitCostVnd, candidates, datePart } = input;
  if (lotCode === null || lotCode === '') {
    const prefix = `NB-${datePart}-`;
    let max = 0;
    for (const candidate of candidates) {
      if (!candidate.lotCode.startsWith(prefix)) continue;
      const suffix = candidate.lotCode.slice(prefix.length);
      if (!/^\d+$/.test(suffix)) continue;
      const n = Number(suffix);
      if (Number.isSafeInteger(n) && n > max) max = n;
    }
    return {
      lotCode: `${prefix}${String(max + 1).padStart(3, '0')}`,
      supplierLotCode: null,
      created: true,
    };
  }
  const code = lotCode;
  const matches = candidates.filter(
    (c) => c.lotCode === code || c.supplierLotCode === code || c.lotCode.startsWith(`${code}#`),
  );
  let result: ReceiptLotResolution;
  if (matches.length === 0) {
    result = { lotCode: code, supplierLotCode: code, created: true };
  } else {
    const merged = matches.find(
      (candidate) => candidate.expiryDate === expiryDate && candidate.unitCostVnd === unitCostVnd,
    );
    if (merged) {
      result = {
        lotCode: merged.lotCode,
        supplierLotCode: merged.supplierLotCode ?? code,
        created: false,
      };
    } else {
      const childPrefix = `${code}#`;
      let max = 0;
      for (const candidate of matches) {
        if (candidate.lotCode === code) {
          max = Math.max(max, 1);
        } else if (candidate.lotCode.startsWith(childPrefix)) {
          const suffix = candidate.lotCode.slice(childPrefix.length);
          if (!/^\d+$/.test(suffix)) continue;
          const n = Number(suffix);
          if (Number.isSafeInteger(n) && n > max) max = n;
        }
      }
      result = { lotCode: `${childPrefix}${max + 1}`, supplierLotCode: code, created: true };
    }
  }
  if (result.lotCode.length > 40) throw new Error('LOT_CODE_TOO_LONG');
  return result;
}

export const stockMovementSchema = z.object({
  id: z.uuid(),
  lineNo: z.number().int().min(1).max(STOCK_LINES_MAX),
  kind: z.enum(STOCK_MOVEMENT_KINDS),
  warehouseId: z.uuid(),
  productId: z.uuid(),
  quantity: z.string(),
  countedQuantity: z.string().nullable(),
  lotCode: z.string().nullable(),
  expiryDate: z.iso.date().nullable(),
  supplierLotCode: z.string().nullable().optional(),
  unitCostVnd: z.number().int().min(0).nullable().optional(),
  enteredUnit: z.string(),
  enteredQuantity: z.string(),
  unitFactor: z.string(),
  reversesMovementId: z.uuid().nullable(),
});
export type StockMovement = z.infer<typeof stockMovementSchema>;

export const stockDocumentSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  kind: z.enum(STOCK_DOCUMENT_KINDS),
  source: z.enum(['manual', 'auto_deduct', 'auto_retry', 'purchase_receipt']),
  warehouseId: z.uuid(),
  destWarehouseId: z.uuid().nullable(),
  appointmentId: z.uuid().nullable(),
  reversesDocumentId: z.uuid().nullable(),
  reasonCode: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
  lines: z.array(stockMovementSchema),
});
export type StockDocument = z.infer<typeof stockDocumentSchema>;

export const stockBalanceSchema = z.object({
  warehouseId: z.uuid(),
  productId: z.uuid(),
  productCode: z.string(),
  productName: z.string(),
  baseUnit: z.string(),
  lotCode: z.string().nullable(),
  expiryDate: z.iso.date().nullable(),
  supplierLotCode: z.string().nullable().optional(),
  unitCostVnd: z.number().int().min(0).nullable().optional(),
  quantity: z.string(),
  updatedAt: z.iso.datetime(),
});
export type StockBalance = z.infer<typeof stockBalanceSchema>;
export const stockBalancePageSchema = z.object({
  items: z.array(stockBalanceSchema),
  nextCursor: z.string().nullable(),
});
export const stockMovementRowSchema = stockMovementSchema.extend({
  documentId: z.uuid(),
  documentCode: z.string(),
  source: stockDocumentSchema.shape.source,
  appointmentId: z.uuid().nullable(),
  createdBy: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
});
export type StockMovementRow = z.infer<typeof stockMovementRowSchema>;
export const stockMovementPageSchema = z.object({
  items: z.array(stockMovementRowSchema),
  nextCursor: z.string().nullable(),
});
export const stockDocumentSummarySchema = stockDocumentSchema.omit({ lines: true }).extend({
  lineCount: z.number().int().min(0),
});
export type StockDocumentSummary = z.infer<typeof stockDocumentSummarySchema>;
export const stockDocumentPageSchema = z.object({
  items: z.array(stockDocumentSummarySchema),
  nextCursor: z.string().nullable(),
});

export function movementKindsOf(kind: StockDocumentKind): readonly StockMovementKind[] {
  return kind === 'transfer' ? ['transfer_out', 'transfer_in'] : [kind];
}

type Parsed = { ok: true; scaled: bigint } | { ok: false; error: 'MALFORMED' | 'TOO_MANY_DIGITS' };

/** Parse an unsigned or signed plain decimal ("12", "-0.5") into an integer scaled by 10^scale. */
function parseScaled(text: string, scale: number, signed: boolean): Parsed {
  const m = (signed ? /^(-?)(\d+)(?:\.(\d+))?$/ : /^()(\d+)(?:\.(\d+))?$/).exec(text);
  if (!m) return { ok: false, error: 'MALFORMED' };
  const frac = m[3] ?? '';
  if (frac.length > scale) return { ok: false, error: 'TOO_MANY_DIGITS' };
  const v = BigInt(m[2]! + frac.padEnd(scale, '0'));
  return { ok: true, scaled: m[1] === '-' ? -v : v };
}

function format(scaled: bigint, scale: number): string {
  const neg = scaled < 0n;
  const s = (neg ? -scaled : scaled).toString().padStart(scale + 1, '0');
  return `${neg ? '-' : ''}${s.slice(0, -scale)}.${s.slice(-scale)}`;
}

/** Take `need` from the lots in the order given; every lot holds more than 0. */
function takeInOrder(
  need: bigint,
  lots: readonly { lotCode: string; scaled: bigint }[],
): { lines: { lotCode: string; quantity: string }[]; shortage: string | null } {
  let remaining = need;
  const lines: { lotCode: string; quantity: string }[] = [];
  for (const lot of lots) {
    if (remaining === 0n) break;
    const take = remaining < lot.scaled ? remaining : lot.scaled;
    lines.push({ lotCode: lot.lotCode, quantity: format(take, QUANTITY_SCALE) });
    remaining -= take;
  }
  return { lines, shortage: remaining === 0n ? null : format(remaining, QUANTITY_SCALE) };
}

/** Allocate exact base-unit quantities by expiry, then ordinal lot code; never mutate the lots. */
export function allocateFefo(
  need: string,
  lots: readonly { lotCode: string; expiryDate: string | null; quantity: string }[],
  today: string,
): { lines: { lotCode: string; quantity: string }[]; shortage: string | null } {
  isoDate.parse(today);
  const parsed = parseScaled(need, QUANTITY_SCALE, false);
  if (!parsed.ok) throw new Error('invalid quantity');
  const available = lots
    .map((lot) => {
      const qty = parseScaled(lot.quantity, QUANTITY_SCALE, true);
      if (!qty.ok) throw new Error('invalid quantity');
      if (lot.expiryDate !== null) isoDate.parse(lot.expiryDate);
      return { ...lot, scaled: qty.scaled };
    })
    .filter((lot) => lot.scaled > 0n && (lot.expiryDate === null || lot.expiryDate >= today))
    .sort((a, b) => {
      if (a.expiryDate !== b.expiryDate) {
        if (a.expiryDate === null) return 1;
        if (b.expiryDate === null) return -1;
        return a.expiryDate < b.expiryDate ? -1 : 1;
      }
      return a.lotCode < b.lotCode ? -1 : a.lotCode > b.lotCode ? 1 : 0;
    });
  return takeInOrder(parsed.scaled, available);
}

/** Give returned base units back to the lots they were sold from, in the order given (the sale
 * document's line order: earliest expiry first). `quantity` is what each lot can still take back. */
export function allocateSaleReturn(
  need: string,
  lots: readonly { lotCode: string; quantity: string }[],
): { lines: { lotCode: string; quantity: string }[]; shortage: string | null } {
  const parsed = parseScaled(need, QUANTITY_SCALE, false);
  if (!parsed.ok || parsed.scaled === 0n) throw new Error('invalid quantity');
  const open = lots
    .map((lot) => {
      const qty = parseScaled(lot.quantity, QUANTITY_SCALE, true);
      if (!qty.ok) throw new Error('invalid quantity');
      return { lotCode: lot.lotCode, scaled: qty.scaled };
    })
    .filter((lot) => lot.scaled > 0n);
  return takeInOrder(parsed.scaled, open);
}

/** Cost of a sale line in whole VND: sum of lot quantity x lot unit cost, rounded half-up once.
 * `null` when there are no lines or any lot has no known cost (nothing is guessed). */
export function saleLineCostVnd(
  lines: readonly { lotCode: string; quantity: string }[],
  unitCostByLot: ReadonlyMap<string, string | null>,
): number | null {
  if (lines.length === 0) return null;
  const unit = 10n ** BigInt(QUANTITY_SCALE);
  const half = unit / 2n;
  let total = 0n;
  for (const line of lines) {
    const cost = unitCostByLot.get(line.lotCode);
    if (cost === undefined || cost === null) return null;
    if (!/^\d+$/.test(cost)) throw new Error('invalid unit cost');
    const q = parseScaled(line.quantity, QUANTITY_SCALE, false);
    if (!q.ok) throw new Error('invalid quantity');
    total += q.scaled * BigInt(cost);
  }
  return Number((total + half) / unit);
}

/** Whether a signed quantity (decimal string) fits the sign CHECK of the movement kind. */
export function isMovementSignValid(kind: StockMovementKind, quantity: string): boolean {
  const p = parseScaled(quantity, QUANTITY_SCALE, true);
  if (!p.ok || p.scaled === 0n || p.scaled > QUANTITY_MAX_SCALED || p.scaled < -QUANTITY_MAX_SCALED)
    return false;
  if (kind === 'receipt' || kind === 'transfer_in' || kind === 'sale_return') return p.scaled > 0n;
  if (kind === 'stocktake' || kind === 'reversal') return true;
  return p.scaled < 0n;
}

export type ConvertResult =
  | { ok: true; quantity: string }
  | {
      ok: false;
      error: 'MALFORMED' | 'NOT_POSITIVE' | 'TOO_MANY_DIGITS' | 'INEXACT' | 'OUT_OF_RANGE';
    };

/**
 * Entered quantity x unit factor (base units per entered unit) as a base-unit quantity with three
 * fraction digits. Rounding is never applied: more digits than numeric(14,3)/(14,6) allow, or a
 * product that needs more than three fraction digits, is refused.
 */
export function convertToBaseQuantity(entered: string, factor: string): ConvertResult {
  const q = parseScaled(entered, QUANTITY_SCALE, false);
  if (!q.ok) return q;
  const f = parseScaled(factor, FACTOR_SCALE, false);
  if (!f.ok) return f;
  if (q.scaled === 0n || f.scaled === 0n) return { ok: false, error: 'NOT_POSITIVE' };
  if (q.scaled > QUANTITY_MAX_SCALED || f.scaled > FACTOR_MAX_SCALED)
    return { ok: false, error: 'OUT_OF_RANGE' };
  const product = q.scaled * f.scaled; // scale 3 + 6
  const unit = 10n ** BigInt(FACTOR_SCALE);
  if (product % unit !== 0n) return { ok: false, error: 'INEXACT' };
  const base = product / unit;
  if (base > QUANTITY_MAX_SCALED) return { ok: false, error: 'OUT_OF_RANGE' };
  return { ok: true, quantity: format(base, QUANTITY_SCALE) };
}

/** Signed counted - current (decimal strings), or null when equal (a zero line is never written). */
export function stocktakeDifference(counted: string, current: string): string | null {
  const c = parseScaled(counted, QUANTITY_SCALE, false);
  const cur = parseScaled(current, QUANTITY_SCALE, false);
  if (!c.ok || !cur.ok) throw new Error('invalid quantity');
  const d = c.scaled - cur.scaled;
  return d === 0n ? null : format(d, QUANTITY_SCALE);
}

export type NormSetCheck =
  | { ok: true }
  | { ok: false; error: 'NORM_INVALID' | 'NORM_DUPLICATE_PRODUCT' | 'NORM_TOO_MANY_LINES' };

/** Shape check of a norm set: at most 50 lines, positive quantity, one line per product. */
export function checkNormSet(
  lines: readonly { productId: string; quantity: string }[],
): NormSetCheck {
  if (lines.length > NORM_LINES_MAX) return { ok: false, error: 'NORM_TOO_MANY_LINES' };
  const seen = new Set<string>();
  for (const l of lines) {
    const p = parseScaled(l.quantity, QUANTITY_SCALE, false);
    if (!p.ok || p.scaled === 0n || p.scaled > QUANTITY_MAX_SCALED)
      return { ok: false, error: 'NORM_INVALID' };
    const id = l.productId.toLowerCase();
    if (seen.has(id)) return { ok: false, error: 'NORM_DUPLICATE_PRODUCT' };
    seen.add(id);
  }
  return { ok: true };
}

// ---- schemas -------------------------------------------------------------------------------

const text = (min: number, max: number) =>
  z.string().refine(
    (s) =>
      isWellFormedText(s) &&
      !s.includes('\u0000') && // PostgreSQL text cannot store NUL.
      [...s].length >= min &&
      [...s].length <= max,
    'invalid text',
  );
export const pendingIssueSchema = z.strictObject({
  id: z.uuid(),
  appointmentId: z.uuid(),
  branchId: z.uuid(),
  productId: z.uuid(),
  productCode: z.string(),
  productName: z.string(),
  baseUnit: z.string(),
  warehouseId: z.uuid().nullable(),
  shortageQuantity: z.string(),
  reasonCode: z.enum(['insufficient_stock', 'no_default_warehouse']),
  sourceDocumentId: z.uuid().nullable(),
  createdAt: z.string(),
  resolution: z
    .strictObject({
      outcome: z.enum(['retried', 'dismissed']),
      documentId: z.uuid().nullable(),
      reason: z.string().nullable(),
      actorUserId: z.uuid(),
      createdAt: z.string(),
    })
    .nullable(),
});
export type PendingIssue = z.infer<typeof pendingIssueSchema>;
export const pendingIssuePageSchema = z.strictObject({
  items: z.array(pendingIssueSchema),
  nextCursor: z.string().nullable(),
});
export const pendingIssueDismissBodySchema = z.strictObject({ reason: text(1, 500) });

const quantityString = (signed: boolean, allowZero: boolean) =>
  z.string().refine((s) => {
    const p = parseScaled(s, QUANTITY_SCALE, signed);
    return p.ok && (allowZero || p.scaled !== 0n) && p.scaled <= QUANTITY_MAX_SCALED;
  }, 'invalid quantity');
const positiveQuantity = quantityString(false, false);
const purchaseOrderLines = z
  .array(
    z
      .object({ productId: z.uuid(), enteredUnit: text(1, 20), enteredQuantity: positiveQuantity })
      .strict(),
  )
  .min(1)
  .max(PURCHASE_ORDER_LINES_MAX)
  .refine(
    (lines) => new Set(lines.map((l) => l.productId.toLowerCase())).size === lines.length,
    'duplicate product',
  );
export const purchaseOrderCreateSchema = z
  .object({
    supplierId: z.uuid(),
    warehouseId: z.uuid(),
    note: text(1, 1000).optional(),
    lines: purchaseOrderLines,
  })
  .strict();
export const purchaseOrderUpdateSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    note: text(1, 1000).nullable().optional(),
    lines: purchaseOrderLines.optional(),
  })
  .strict()
  .refine((b) => b.note !== undefined || b.lines !== undefined, 'missing update field');
export const purchaseOrderApproveSchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
});
export const purchaseOrderReasonSchema = z.strictObject({
  reason: text(1, 500),
  expectedVersion: z.number().int().min(1).optional(),
});
export const purchaseOrderLineSchema = z.object({
  id: z.uuid(),
  lineNo: z.number().int().min(1).max(PURCHASE_ORDER_LINES_MAX),
  productId: z.uuid(),
  orderedUnit: z.string(),
  orderedUnitFactor: z.string(),
  orderedEnteredQuantity: z.string(),
  orderedQuantity: z.string(),
  receivedQuantity: z.string(),
});
export const purchaseOrderSummarySchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  code: z.string(),
  supplierId: z.uuid(),
  warehouseId: z.uuid(),
  status: z.enum(PURCHASE_ORDER_STATUSES),
  note: z.string().nullable(),
  createdBy: z.uuid(),
  approvedBy: z.uuid().nullable(),
  approvedAt: z.iso.datetime().nullable(),
  cancelledBy: z.uuid().nullable(),
  cancelledAt: z.iso.datetime().nullable(),
  cancelReason: z.string().nullable(),
  closedShort: z.boolean(),
  closeReason: z.string().nullable(),
  completedAt: z.iso.datetime().nullable(),
  version: z.number().int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  lineCount: z.number().int().min(0).max(PURCHASE_ORDER_LINES_MAX),
});
export const purchaseOrderSchema = purchaseOrderSummarySchema.extend({
  lines: z.array(purchaseOrderLineSchema),
});
export const purchaseOrderPageSchema = z.object({
  items: z.array(purchaseOrderSummarySchema),
  nextCursor: z.string().nullable(),
});
export type PurchaseOrderSummary = z.infer<typeof purchaseOrderSummarySchema>;
export type PurchaseOrder = z.infer<typeof purchaseOrderSchema>;
const factorString = z.string().refine((s) => {
  const p = parseScaled(s, FACTOR_SCALE, false);
  return p.ok && p.scaled > 0n && p.scaled <= FACTOR_MAX_SCALED;
}, 'invalid factor');
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'invalid date');
export const purchaseOrderReceiptLotQuerySchema = z.strictObject({
  productId: z.uuid(),
  lotCode: text(1, 40),
});
export type PurchaseOrderReceiptLotQuery = z.infer<typeof purchaseOrderReceiptLotQuerySchema>;
export const purchaseOrderReceiptLotSchema = z
  .strictObject({
    exists: z.boolean(),
    expiryDate: isoDate.nullable(),
  })
  .refine((result) => result.exists || result.expiryDate === null, {
    message: 'absent lot cannot have an expiry date',
    path: ['expiryDate'],
  });
export type PurchaseOrderReceiptLot = z.infer<typeof purchaseOrderReceiptLotSchema>;
export const receiptLotCode = z
  .string()
  .refine((c) => isWellFormedText(c) && !c.includes('\u0000') && [...c].length >= 1, 'invalid text')
  .refine((c) => [...c].length <= 40, 'lot code too long')
  .refine((c) => !c.includes('#') && !c.toUpperCase().startsWith('NB-'), 'lot code reserved');
export const unitCostSchema = z.int().min(0).max(MAX_UNIT_PRICE_VND).nullable().optional();
const lotFields = {
  lotCode: text(1, 40).optional(),
  expiryDate: isoDate.optional(),
};
const needsLotForExpiry = (l: { lotCode?: string | undefined; expiryDate?: string | undefined }) =>
  l.expiryDate === undefined || l.lotCode !== undefined;

export const purchaseOrderReceiptBodySchema = z.strictObject({
  note: text(1, 500).optional(),
  lines: z
    .array(
      z.strictObject({
        lineId: z.uuid(),
        enteredUnit: text(1, 20),
        enteredQuantity: positiveQuantity,
        lotCode: receiptLotCode.optional(),
        expiryDate: isoDate.optional(),
        unitCostVnd: unitCostSchema,
      }),
    )
    .min(1)
    .max(STOCK_LINES_MAX),
});
export const purchaseOrderReceiptSchema = z.object({
  document: stockDocumentSchema,
  order: purchaseOrderSchema,
});

const docCommon = {
  warehouseId: z.uuid(),
  reasonCode: text(1, 40).optional(),
  note: text(0, 500).optional(),
};

export const stockLineSchema = z
  .object({
    productId: z.uuid(),
    enteredUnit: text(1, 20),
    enteredQuantity: positiveQuantity,
    ...lotFields,
  })
  .strict()
  .refine(needsLotForExpiry, { message: 'expiry needs a lot', path: ['expiryDate'] });
export type StockLine = z.infer<typeof stockLineSchema>;

export const stockReceiptLineSchema = z.strictObject({
  productId: z.uuid(),
  enteredUnit: text(1, 20),
  enteredQuantity: positiveQuantity,
  lotCode: receiptLotCode.optional(),
  expiryDate: isoDate.optional(),
  unitCostVnd: unitCostSchema,
});
export const stockReceiptBodySchema = z.strictObject({
  ...docCommon,
  lines: z.array(stockReceiptLineSchema).min(1).max(STOCK_LINES_MAX),
});

/** Consumption and disposal share one body (the route fixes the kind). */
export const stockDocumentBodySchema = z
  .object({
    ...docCommon,
    appointmentId: z.uuid().optional(),
    lines: z.array(stockLineSchema).min(1).max(STOCK_LINES_MAX),
  })
  .strict();

export const stockConsumptionBodySchema = z
  .object({
    ...docCommon,
    lines: z.array(stockLineSchema).min(1).max(STOCK_LINES_MAX),
  })
  .strict();

export const stockTransferBodySchema = z
  .object({
    ...docCommon,
    destWarehouseId: z.uuid(),
    lines: z.array(stockLineSchema).min(1).max(STOCK_TRANSFER_LINES_MAX),
  })
  .strict()
  .refine((b) => b.warehouseId.toLowerCase() !== b.destWarehouseId.toLowerCase(), {
    message: 'same warehouse',
    path: ['destWarehouseId'],
  });

export const stockStocktakeBodySchema = z
  .object({
    ...docCommon,
    lines: z
      .array(
        z
          .object({
            productId: z.uuid(),
            countedQuantity: quantityString(false, true),
            lotCode: lotFields.lotCode,
            expiryDate: lotFields.expiryDate,
          })
          .strict()
          .refine(needsLotForExpiry, { message: 'expiry needs a lot', path: ['expiryDate'] }),
      )
      .min(1)
      .max(STOCK_LINES_MAX),
  })
  .strict();

export const stockReversalBodySchema = z
  .object({
    reasonCode: text(1, 40).optional(),
    note: text(0, 500).optional(),
  })
  .strict();

const unitsSchema = z
  .array(z.object({ name: text(1, 20), factor: factorString }).strict())
  .max(PRODUCT_UNITS_MAX);
const unitNamesDistinct = (b: { baseUnit: string; units?: { name: string }[] | undefined }) => {
  const names = [b.baseUnit, ...(b.units ?? []).map((u) => u.name)].map((n) => n.toLowerCase());
  return new Set(names).size === names.length;
};

export const productSchema = z.object({
  id: z.uuid(),
  code: text(1, 40),
  name: text(1, 200),
  category: text(1, 60).nullable(),
  kind: z.enum(PRODUCT_KIND_CODES),
  baseUnit: text(1, 20),
  salePriceVnd: z.number().int().min(0).max(MAX_UNIT_PRICE_VND).nullable().optional(),
  units: z.array(z.object({ id: z.uuid(), name: text(1, 20), factor: factorString })),
  /** Signed read URL of the image (S28-02); null without an image or without storage. Never the key. */
  imageUrl: z.url().nullable(),
  hasImage: z.boolean(),
  status: z.enum(['active', 'archived']),
  archivedAt: z.iso.datetime().nullable(),
  version: z.number().int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Product = z.infer<typeof productSchema>;
export const productPageSchema = z.object({
  items: z.array(productSchema),
  nextCursor: z.string().nullable(),
});

export const productCreateSchema = z
  .object({
    code: text(1, 40),
    name: text(1, 200),
    category: text(1, 60).optional(),
    kind: z.enum(PRODUCT_KIND_CODES),
    baseUnit: text(1, 20),
    salePriceVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND).nullable().optional(),
    units: unitsSchema.default([]),
  })
  .strict()
  .refine(unitNamesDistinct, { message: 'unit name duplicate', path: ['units'] });

export const productUpdateSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    name: text(1, 200).optional(),
    category: text(1, 60).nullable().optional(),
    baseUnit: text(1, 20).optional(),
    salePriceVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND).nullable().optional(),
    units: unitsSchema.optional(),
  })
  .strict()
  .refine(
    (b) =>
      b.units === undefined ||
      new Set(b.units.map((u) => u.name.toLowerCase())).size === b.units.length,
    {
      message: 'unit name duplicate',
      path: ['units'],
    },
  );

/** Product image (S28-02): attach an uploaded key, or remove the image; both lock on the version. */
export const productImageAssociateSchema = z.strictObject({
  uploadKey: z.string().max(200),
  expectedVersion: z.number().int().min(1),
});
export const productImageRemoveSchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
});

const supplierFields = {
  name: text(1, 200),
  contactName: text(1, 100),
  phoneE164: z.string().regex(/^\+[1-9][0-9]{6,14}$/),
  email: z.email().max(200),
  note: text(1, 1000),
};
export const supplierCreateSchema = z
  .object({
    name: supplierFields.name,
    contactName: supplierFields.contactName.optional(),
    phoneE164: supplierFields.phoneE164.optional(),
    email: supplierFields.email.optional(),
    note: supplierFields.note.optional(),
  })
  .strict();
export const supplierUpdateSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    name: supplierFields.name.optional(),
    contactName: supplierFields.contactName.nullable().optional(),
    phoneE164: supplierFields.phoneE164.nullable().optional(),
    email: supplierFields.email.nullable().optional(),
    note: supplierFields.note.nullable().optional(),
  })
  .strict()
  .refine(
    (b) =>
      Object.entries(b).some(([key, value]) => key !== 'expectedVersion' && value !== undefined),
    'missing update field',
  );
export const supplierSchema = z.object({
  id: z.uuid(),
  name: supplierFields.name,
  contactName: supplierFields.contactName.nullable(),
  phoneE164: supplierFields.phoneE164.nullable(),
  email: supplierFields.email.nullable(),
  note: supplierFields.note.nullable(),
  status: z.enum(['active', 'archived']),
  archivedAt: z.iso.datetime().nullable(),
  version: z.number().int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Supplier = z.infer<typeof supplierSchema>;
export const supplierPageSchema = z.object({
  items: z.array(supplierSchema),
  nextCursor: z.string().nullable(),
});

export const warehouseCreateSchema = z
  .object({
    name: text(1, 100),
    branchId: z.uuid().nullable(),
  })
  .strict();
export const warehouseUpdateSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    name: text(1, 100),
  })
  .strict();
export const warehouseSchema = z.object({
  id: z.uuid(),
  branchId: z.uuid().nullable(),
  name: text(1, 100),
  isDefault: z.boolean(),
  status: z.enum(['active', 'archived']),
  archivedAt: z.iso.datetime().nullable(),
  version: z.number().int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Warehouse = z.infer<typeof warehouseSchema>;
export const warehousePageSchema = z.object({
  items: z.array(warehouseSchema),
  nextCursor: z.string().nullable(),
});

export const normSetPutSchema = z
  .object({
    expectedVersion: z.number().int().min(0), // 0 = the first write (no set yet)
    lines: z
      .array(z.object({ productId: z.uuid(), quantity: positiveQuantity }).strict())
      .max(NORM_LINES_MAX),
  })
  .strict()
  .refine(
    (b) => new Set(b.lines.map((line) => line.productId.toLowerCase())).size === b.lines.length,
    { message: 'duplicate product', path: ['lines'] },
  );

export const normSetSchema = z.object({
  serviceId: z.uuid(),
  version: z.number().int().min(0),
  lines: z.array(
    z.object({
      productId: z.uuid(),
      productCode: text(1, 40),
      productName: text(1, 200),
      baseUnit: text(1, 20),
      productStatus: z.enum(['active', 'archived']),
      quantity: positiveQuantity,
    }),
  ),
});
export type NormSet = z.infer<typeof normSetSchema>;

export const consumptionAvailabilitySchema = z.strictObject({ enabled: z.literal(true) });
export type ConsumptionAvailability = z.infer<typeof consumptionAvailabilitySchema>;
export const consumptionDeductionSchema = z.strictObject({
  appointmentId: z.uuid(),
  status: z.enum(['off', 'none', 'deducted', 'pending']),
});
export type ConsumptionDeduction = z.infer<typeof consumptionDeductionSchema>;

export const consumptionExtraMaterialsSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        productId: z.uuid(),
        code: text(1, 40),
        name: text(1, 200),
        baseUnit: text(1, 20),
      }),
    )
    .max(50),
  nextCursor: z.string().max(100).nullable(),
});
export type ConsumptionExtraMaterials = z.infer<typeof consumptionExtraMaterialsSchema>;

export const consumptionOptionsQuerySchema = z
  .strictObject({
    includeExtra: z.enum(['true', 'false']).optional(),
    q: text(0, 200).optional(),
    cursor: z.string().max(100).optional(),
    limit: z.string().max(3).optional(),
  })
  .refine(
    ({ includeExtra, q, cursor, limit }) =>
      includeExtra === 'true' || (q === undefined && cursor === undefined && limit === undefined),
    { message: 'search fields require includeExtra=true', path: ['includeExtra'] },
  );
export type ConsumptionOptionsQuery = z.infer<typeof consumptionOptionsQuerySchema>;

export const consumptionOptionsSchema = z.object({
  appointmentId: z.uuid(),
  branchId: z.uuid(),
  serviceId: z.uuid(),
  status: z.enum(['checked_in', 'in_progress', 'completed']),
  restrictedToNorm: z.boolean(),
  norm: z.array(
    z.object({
      productId: z.uuid(),
      productCode: z.string(),
      productName: z.string(),
      baseUnit: z.string(),
      productStatus: z.enum(['active', 'archived']),
      quantity: z.string(),
      units: z.array(z.string()),
    }),
  ),
  warehouses: z.array(z.object({ id: z.uuid(), name: z.string(), isDefault: z.boolean() })),
  lots: z.array(
    z.object({
      warehouseId: z.uuid(),
      productId: z.uuid(),
      lotCode: z.string(),
      expiryDate: z.string().nullable(),
    }),
  ),
  extraMaterials: consumptionExtraMaterialsSchema.optional(),
});
export type ConsumptionOptions = z.infer<typeof consumptionOptionsSchema>;
