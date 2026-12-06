// Pure rules for recording the materials used on one appointment (S8-17b2): who may consume or read
// the deduction status, how a manual form becomes the exact POST body, and how retries keep one
// Idempotency-Key per uncertain attempt. No balances, costs or customer details live here.
import {
  QUANTITY_SCALE,
  STOCK_LINES_MAX,
  type ConsumptionExtraMaterials,
  type ConsumptionOptions,
} from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';
import type { Me } from '@/lib/auth/use-me';

export const IN_SERVICE_STATUSES = ['checked_in', 'in_progress', 'completed'] as const;
export type InServiceStatus = (typeof IN_SERVICE_STATUSES)[number];

/** The signed-in user as far as the consumption rules need: id + effective scopes. */
export type ConsumptionViewer = {
  userId: string | null | undefined;
  permissions: Me['permissions'];
};

/** The appointment fields the access rules read (all from the detail DTO). */
export type ConsumptionAppointmentRef = {
  id: string;
  branchId: string;
  status: string;
  performerUserId: string | null;
};

export type ExtraMaterial = ConsumptionExtraMaterials['items'][number];

export type LotChoice = { kind: 'unset' } | { kind: 'none' } | { kind: 'lot'; lotCode: string };

export type ConsumptionDraftLine = {
  key: string;
  productId: string;
  source: 'norm' | 'extra';
  /** Typed by the user in base units; never prefilled from the recipe. */
  quantity: string;
  /** Recipe quantity shown for reference only, null for extra materials. */
  referenceQuantity: string | null;
  lot: LotChoice;
};

export type ConsumptionForm = {
  warehouseId: string | null;
  note: string;
  lines: ConsumptionDraftLine[];
};

export type ConsumptionRequestLine = {
  productId: string;
  enteredUnit: string;
  enteredQuantity: string;
  lotCode?: string;
  expiryDate?: string;
};

export type ConsumptionRequestBody = {
  warehouseId: string;
  note?: string;
  lines: ConsumptionRequestLine[];
};

export type QuantityError = 'required' | 'invalid' | 'zero' | 'precision' | 'range';
export type QuantityResult = { ok: true; quantity: string } | { ok: false; error: QuantityError };

export type ConsumptionFieldError = {
  /** Draft line key, null for form-level errors. */
  lineKey: string | null;
  field: 'warehouse' | 'lines' | 'note' | 'material' | 'quantity' | 'lot';
  code:
    | QuantityError
    | 'warehouse'
    | 'noLines'
    | 'tooManyLines'
    | 'noteTooLong'
    | 'unknownMaterial'
    | 'inactiveMaterial'
    | 'notInRecipe'
    | 'lotRequired'
    | 'unknownLot'
    | 'duplicate';
};

export type BuildResult =
  | { ok: true; body: ConsumptionRequestBody; lineKeys: string[] }
  | { ok: false; errors: ConsumptionFieldError[] };

export type AttemptOutcome = 'pending' | 'completed' | 'uncertain' | 'rejected' | 'keyReused';

export type ConsumptionIntent = {
  key: string;
  body: Readonly<ConsumptionRequestBody>;
  fingerprint: string;
  outcome: AttemptOutcome;
};

export type PrepareResult =
  { ok: true; intent: ConsumptionIntent } | { ok: false; reason: 'keyReused' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);
const norm = (id: string) => id.toLowerCase();

// Mirrors the shared stock line schema: numeric(14,3), positive, plain decimal, no exponent.
const QUANTITY_MAX_SCALED = 10n ** 14n - 1n;
const NOTE_MAX = 500;
const READER_PERMISSIONS = ['inventory.view', 'inventory.manage'] as const;

export function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  return typeof a === 'string' && typeof b === 'string' && a !== '' && norm(a) === norm(b);
}

export function isInServiceStatus(status: string): status is InServiceStatus {
  return (IN_SERVICE_STATUSES as readonly string[]).includes(status);
}

type Scope = Me['permissions'][string];
const scopeOf = (viewer: ConsumptionViewer, permission: string): Scope | undefined =>
  viewer.permissions[permission];
const coversBranch = (scope: Scope | undefined, branchId: string): boolean =>
  scope !== undefined && (scope.all || scope.branchIds.some((id) => sameId(id, branchId)));
const validRefs = (viewer: ConsumptionViewer, appointment: ConsumptionAppointmentRef) =>
  isUuid(viewer.userId) && isUuid(appointment.id) && isUuid(appointment.branchId);

/** Whether the user may record consumption on this appointment (inventory.consume only). */
export function canConsumeAppointment(
  viewer: ConsumptionViewer,
  appointment: ConsumptionAppointmentRef,
): boolean {
  if (!validRefs(viewer, appointment) || !isInServiceStatus(appointment.status)) return false;
  const scope = scopeOf(viewer, 'inventory.consume');
  if (scope === undefined) return false;
  if (coversBranch(scope, appointment.branchId)) return true;
  return (
    (scope.assigned || scope.own) &&
    isUuid(appointment.performerUserId) &&
    sameId(appointment.performerUserId, viewer.userId)
  );
}

/** Whether the deduction status may be read: reader branch/all coverage, or consume eligibility. */
export function canReadDeduction(
  viewer: ConsumptionViewer,
  appointment: ConsumptionAppointmentRef,
): boolean {
  if (!validRefs(viewer, appointment)) return false;
  if (READER_PERMISSIONS.some((p) => coversBranch(scopeOf(viewer, p), appointment.branchId)))
    return true;
  return canConsumeAppointment(viewer, appointment);
}

/** Validates a base-unit quantity with the exact limits of the shared stock line schema. */
export function validateQuantity(raw: string): QuantityResult {
  const text = raw.trim();
  if (text === '') return { ok: false, error: 'required' };
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return { ok: false, error: 'invalid' };
  const frac = m[2] ?? '';
  if (frac.length > QUANTITY_SCALE) return { ok: false, error: 'precision' };
  const scaled = BigInt(m[1]! + frac.padEnd(QUANTITY_SCALE, '0'));
  if (scaled === 0n) return { ok: false, error: 'zero' };
  if (scaled > QUANTITY_MAX_SCALED) return { ok: false, error: 'range' };
  return { ok: true, quantity: text };
}

/** Starting form: default warehouse, one empty line per active recipe material. */
export function initialConsumptionForm(options: ConsumptionOptions): ConsumptionForm {
  const fallback = options.warehouses.length === 1 ? options.warehouses[0] : undefined;
  const warehouse = options.warehouses.find((w) => w.isDefault) ?? fallback;
  return {
    warehouseId: warehouse?.id ?? null,
    note: '',
    lines: options.norm
      .filter((n) => n.productStatus === 'active')
      .map((n, index) => ({
        key: `norm-${index}-${norm(n.productId)}`,
        productId: n.productId,
        source: 'norm' as const,
        quantity: '',
        referenceQuantity: n.quantity,
        lot: { kind: 'unset' as const },
      })),
  };
}

/** Adds a page of extra materials, dropping duplicates and materials already in the recipe. */
export function mergeExtraMaterials(
  known: readonly ExtraMaterial[],
  page: readonly ExtraMaterial[],
  options: Pick<ConsumptionOptions, 'norm'>,
): ExtraMaterial[] {
  const seen = new Set(options.norm.map((n) => norm(n.productId)));
  const out: ExtraMaterial[] = [];
  for (const item of [...known, ...page]) {
    const id = norm(item.productId);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

type Material = { productId: string; baseUnit: string; active: boolean };

/** Retains server lot spelling/expiry while deduplicating overlapping options/search pages. */
export function mergeConsumptionLots(
  ...groups: readonly (readonly ConsumptionOptions['lots'][number][])[]
): ConsumptionOptions['lots'] {
  const seen = new Set<string>();
  return groups.flatMap((lots) =>
    lots.filter((lot) => {
      const key = JSON.stringify([norm(lot.warehouseId), norm(lot.productId), norm(lot.lotCode)]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
}

function findMaterial(
  options: ConsumptionOptions,
  extras: readonly ExtraMaterial[],
  productId: string,
): Material | 'notInRecipe' | 'unknown' {
  const n = options.norm.find((m) => sameId(m.productId, productId));
  if (n)
    return {
      productId: norm(n.productId),
      baseUnit: n.baseUnit,
      active: n.productStatus === 'active',
    };
  if (options.restrictedToNorm) return 'notInRecipe';
  const e = extras.find((m) => sameId(m.productId, productId));
  return e ? { productId: norm(e.productId), baseUnit: e.baseUnit, active: true } : 'unknown';
}

export function buildConsumptionRequest(
  options: ConsumptionOptions,
  form: ConsumptionForm,
  extras: readonly ExtraMaterial[],
): BuildResult {
  const errors: ConsumptionFieldError[] = [];
  const warehouse = options.warehouses.find((w) => sameId(w.id, form.warehouseId));
  if (!warehouse) errors.push({ lineKey: null, field: 'warehouse', code: 'warehouse' });
  if (form.lines.length === 0) errors.push({ lineKey: null, field: 'lines', code: 'noLines' });
  if (form.lines.length > STOCK_LINES_MAX)
    errors.push({ lineKey: null, field: 'lines', code: 'tooManyLines' });
  const note = form.note.trim();
  if ([...note].length > NOTE_MAX)
    errors.push({ lineKey: null, field: 'note', code: 'noteTooLong' });

  const lines: ConsumptionRequestLine[] = [];
  const seen = new Set<string>();
  for (const draft of form.lines) {
    const lineKey = draft.key;
    const material = findMaterial(options, extras, draft.productId);
    if (material === 'notInRecipe' || material === 'unknown') {
      const code = material === 'notInRecipe' ? 'notInRecipe' : 'unknownMaterial';
      errors.push({ lineKey, field: 'material', code });
      continue;
    }
    if (!material.active) {
      errors.push({ lineKey, field: 'material', code: 'inactiveMaterial' });
      continue;
    }
    let lineOk = true;
    const quantity = validateQuantity(draft.quantity);
    if (!quantity.ok) {
      errors.push({ lineKey, field: 'quantity', code: quantity.error });
      lineOk = false;
    }
    let lot: { lotCode: string; expiryDate: string | null } | null = null;
    if (draft.lot.kind === 'unset') {
      errors.push({ lineKey, field: 'lot', code: 'lotRequired' });
      lineOk = false;
    } else if (draft.lot.kind === 'lot' && warehouse) {
      const code = draft.lot.lotCode;
      const found = options.lots.find(
        (l) =>
          l.lotCode === code &&
          sameId(l.warehouseId, warehouse.id) &&
          sameId(l.productId, material.productId),
      );
      if (!found) {
        errors.push({ lineKey, field: 'lot', code: 'unknownLot' });
        lineOk = false;
      } else lot = found;
    } else if (draft.lot.kind === 'lot') lineOk = false; // warehouse error already reported
    if (!lineOk || !quantity.ok) continue;
    const identity = `${material.productId}\u0000${lot ? `lot:${lot.lotCode}` : 'none'}`;
    if (seen.has(identity)) {
      errors.push({ lineKey, field: 'material', code: 'duplicate' });
      continue;
    }
    seen.add(identity);
    const out: ConsumptionRequestLine = {
      productId: material.productId,
      enteredUnit: material.baseUnit,
      enteredQuantity: quantity.quantity,
    };
    if (lot) {
      out.lotCode = lot.lotCode;
      if (lot.expiryDate !== null) out.expiryDate = lot.expiryDate;
    }
    lines.push(out);
  }
  if (errors.length > 0 || !warehouse) return { ok: false, errors };
  const body: ConsumptionRequestBody = { warehouseId: norm(warehouse.id), lines };
  if (note !== '') body.note = note;
  return { ok: true, body, lineKeys: form.lines.map((l) => l.key) };
}

/** Maps the server's 1-based lineNo back to the submitted draft line key. */
export function lineKeyForServerLineNo(
  lineKeys: readonly string[],
  lineNo: unknown,
): string | null {
  if (typeof lineNo !== 'number' || !Number.isInteger(lineNo)) return null;
  return lineKeys[lineNo - 1] ?? null;
}

/** Classifies one POST attempt: null error = completed. */
export function attemptOutcome(error: unknown): AttemptOutcome {
  if (error === null || error === undefined) return 'completed';
  if (error instanceof ApiError) {
    if (error.code === 'IDEMPOTENCY_KEY_REUSED') return 'keyReused';
    // The server may or may not have applied it: the same key must be retried.
    if (error.status >= 500 || error.status === 408 || error.status === 429) return 'uncertain';
    return 'rejected';
  }
  // Network failure, abort or anything unknown: the outcome is not known.
  return 'uncertain';
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function freezeBody(body: ConsumptionRequestBody): Readonly<ConsumptionRequestBody> {
  const copy = JSON.parse(JSON.stringify(body)) as ConsumptionRequestBody;
  for (const l of copy.lines) Object.freeze(l);
  Object.freeze(copy.lines);
  return Object.freeze(copy);
}

/**
 * Freezes the body + Idempotency-Key for the next attempt. An unchanged retry of an unfinished
 * attempt reuses both; an edited pending/uncertain attempt retains its key so the server can
 * detect a body mismatch. A completed intent gets a fresh key; after
 * IDEMPOTENCY_KEY_REUSED a new key needs an explicit acknowledgement.
 */
export function prepareIntent(
  previous: ConsumptionIntent | null,
  body: ConsumptionRequestBody,
  makeKey: () => string,
  opts: { acknowledgeKeyReuse?: boolean } = {},
): PrepareResult {
  if (previous?.outcome === 'keyReused' && opts.acknowledgeKeyReuse !== true)
    return { ok: false, reason: 'keyReused' };
  const fingerprint = canonical(body);
  if (previous && (previous.outcome === 'pending' || previous.outcome === 'uncertain'))
    return {
      ok: true,
      intent: {
        key: previous.key,
        body: previous.fingerprint === fingerprint ? previous.body : freezeBody(body),
        fingerprint,
        outcome: 'pending',
      },
    };
  return {
    ok: true,
    intent: { key: makeKey(), body: freezeBody(body), fingerprint, outcome: 'pending' },
  };
}

export function settleIntent(intent: ConsumptionIntent, error: unknown): ConsumptionIntent {
  return { ...intent, outcome: attemptOutcome(error) };
}
