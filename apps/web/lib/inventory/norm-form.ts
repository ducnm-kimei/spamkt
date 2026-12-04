import { checkNormSet, NORM_LINES_MAX, normSetPutSchema } from '@spamkt/shared';

export type NormProduct = {
  id: string;
  code: string;
  name: string;
  kind: 'consumable' | 'retail';
  status: 'active' | 'archived';
  baseUnit: string;
};
export type NormLineDraft = { key: string; product: NormProduct | null; quantity: string };
export type NormFormInput = {
  expectedVersion: number;
  lines: NormLineDraft[];
  confirmClear: boolean;
};
export type NormFormResult =
  | { ok: true; body: ReturnType<typeof normSetPutSchema.parse> }
  | {
      ok: false;
      formError?: 'version' | 'tooManyLines' | 'clearConfirmation';
      lineErrors: Record<string, 'product' | 'productArchived' | 'quantity' | 'duplicateProduct'>;
    };

const GROUPED_THOUSANDS = /^\d{1,3}(?:\.\d{3})+$/;
const QUANTITY_INPUT = /^(?:\d{1,11}(?:[.,]\d{1,3})?|[.,]\d{1,3})$/;

function normalizeQuantity(value: string): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // Reject dotted thousands before normalization, while keeping 0.xxx decimal quantities.
  if (GROUPED_THOUSANDS.test(trimmed) && !/^0\.\d{3}$/.test(trimmed)) return null;
  if (!QUANTITY_INPUT.test(trimmed)) return null;
  const [integer, fraction = ''] = trimmed.replace(',', '.').split('.');
  return `${integer || '0'}.${fraction.padEnd(3, '0')}`;
}

export function buildNormBody(input: NormFormInput): NormFormResult {
  if (!normSetPutSchema.shape.expectedVersion.safeParse(input.expectedVersion).success) {
    return { ok: false, formError: 'version', lineErrors: {} };
  }
  if (input.lines.length > NORM_LINES_MAX) {
    return { ok: false, formError: 'tooManyLines', lineErrors: {} };
  }
  if (input.lines.length === 0 && !input.confirmClear) {
    return { ok: false, formError: 'clearConfirmation', lineErrors: {} };
  }

  const lineErrors: Record<
    string,
    'product' | 'productArchived' | 'quantity' | 'duplicateProduct'
  > = {};
  const lines: ReturnType<typeof normSetPutSchema.parse>['lines'] = [];
  const seen = new Set<string>();
  for (const row of input.lines) {
    const product = row.product;
    if (
      !product ||
      product.kind !== 'consumable' ||
      !normSetPutSchema.shape.lines.element.shape.productId.safeParse(product.id).success
    ) {
      lineErrors[row.key] = 'product';
      continue;
    }
    if (product.status !== 'active') {
      lineErrors[row.key] = 'productArchived';
      continue;
    }
    const productId = product.id.toLowerCase();
    if (seen.has(productId)) {
      lineErrors[row.key] = 'duplicateProduct';
      continue;
    }
    seen.add(productId);

    const quantity = normalizeQuantity(row.quantity);
    if (quantity === null || !checkNormSet([{ productId: product.id, quantity }]).ok) {
      lineErrors[row.key] = 'quantity';
      continue;
    }
    lines.push({ productId: product.id, quantity });
  }
  if (Object.keys(lineErrors).length > 0) return { ok: false, lineErrors };

  return {
    ok: true,
    body: normSetPutSchema.parse({ expectedVersion: input.expectedVersion, lines }),
  };
}
