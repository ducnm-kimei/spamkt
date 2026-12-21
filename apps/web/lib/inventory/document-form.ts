import {
  convertToBaseQuantity,
  MAX_UNIT_PRICE_VND,
  STOCK_LINES_MAX,
  STOCK_TRANSFER_LINES_MAX,
} from '@spamkt/shared';
import type { Me } from '@/lib/auth/use-me';
import { canManageAll, manageCoversBranch } from './access';
import type { Product } from './products';
import type { Warehouse } from './warehouses';
import type { components } from '@/lib/api/schema';

export const DOCUMENT_FORM_KINDS = ['receipt', 'transfer', 'stocktake', 'disposal'] as const;
export type DocumentFormKind = (typeof DOCUMENT_FORM_KINDS)[number];
export type LineDraft = {
  key: string;
  product: Product | null;
  unit: string;
  quantity: string;
  lotCode: string;
  expiryDate: string;
  unitCost: string;
};
export type LineError = 'product' | 'quantity' | 'cost' | 'duplicateLot' | 'notInStock';
export type FormError = 'warehouse' | 'destination' | 'sameWarehouse' | 'noLines' | 'tooManyLines';
export type DocumentFormResult =
  | { ok: true; body: components['schemas']['StockDocumentBodyDto'] }
  | { ok: false; formError?: FormError; lineErrors: Record<string, LineError> };

export const newLine = (key: string): LineDraft => ({
  key,
  product: null,
  unit: '',
  quantity: '',
  lotCode: '',
  expiryDate: '',
  unitCost: '',
});
export const normalizeQuantity = (value: string) => value.trim().replace(',', '.');
const GROUPED_THOUSANDS = /^\d{1,3}(?:\.\d{3})+$/;

function isGroupedThousands(value: string): boolean {
  const trimmed = value.trim();
  if (!GROUPED_THOUSANDS.test(trimmed)) return false;
  const groups = trimmed.split('.');
  // A single 0.xxx group remains a decimal quantity (for example, 0.500).
  return groups.length !== 2 || groups[0] !== '0';
}

export function unitOptions(product: Product | null): { name: string; factor: string }[] {
  if (!product) return [];
  const units = product.units.map(({ name, factor }) => ({ name, factor }));
  return [{ name: product.baseUnit, factor: '1' }, ...units];
}

function factorOf(line: LineDraft): string {
  if (!line.product) return '';
  return (
    unitOptions(line.product).find(
      ({ name }) => name.toLowerCase() === line.unit.trim().toLowerCase(),
    )?.factor ?? ''
  );
}

export function linePreview(line: LineDraft): { ok: true; base: string } | { ok: false } | null {
  if (!line.product || !line.quantity.trim()) return null;
  if (isGroupedThousands(line.quantity)) return { ok: false };
  const converted = convertToBaseQuantity(normalizeQuantity(line.quantity), factorOf(line));
  return converted.ok ? { ok: true, base: converted.quantity } : { ok: false };
}

export function writableWarehouses(
  me: Pick<Me, 'permissions'>,
  warehouses: Warehouse[],
): Warehouse[] {
  return warehouses.filter(
    (warehouse) =>
      warehouse.status === 'active' &&
      (warehouse.branchId === null ? canManageAll(me) : manageCoversBranch(me, warehouse.branchId)),
  );
}

const COUNTED_QUANTITY = /^\d{1,11}(?:\.\d{1,3})?$/;
const UNIT_COST = /^\d+$/;
const validUnitCost = (value: string) => {
  const trimmed = value.trim();
  return trimmed === '' || (UNIT_COST.test(trimmed) && Number(trimmed) <= MAX_UNIT_PRICE_VND);
};

export function buildDocumentBody(input: {
  kind: DocumentFormKind;
  warehouseId: string;
  destWarehouseId: string;
  note: string;
  lines: LineDraft[];
  costAllowed?: boolean;
  outOfStockProductIds?: ReadonlySet<string>;
}): DocumentFormResult {
  let formError: FormError | undefined;
  if (!input.warehouseId.trim()) formError = 'warehouse';
  else if (input.kind === 'transfer' && !input.destWarehouseId.trim()) formError = 'destination';
  else if (
    input.kind === 'transfer' &&
    input.destWarehouseId.toLowerCase() === input.warehouseId.toLowerCase()
  )
    formError = 'sameWarehouse';
  const max = input.kind === 'transfer' ? STOCK_TRANSFER_LINES_MAX : STOCK_LINES_MAX;
  if (!formError && input.lines.length === 0) formError = 'noLines';
  else if (!formError && input.lines.length > max) formError = 'tooManyLines';

  const lineErrors: Record<string, LineError> = {};
  const seenLots = new Set<string>();
  input.lines.forEach((line) => {
    if (!line.product) {
      lineErrors[line.key] = 'product';
      return;
    }
    const lotCode = line.lotCode.trim();
    if (input.kind === 'stocktake') {
      const counted = normalizeQuantity(line.quantity);
      if (isGroupedThousands(line.quantity) || !COUNTED_QUANTITY.test(counted))
        lineErrors[line.key] = 'quantity';
      if (lineErrors[line.key]) return;
      const lotKey = `${line.product.id.toLowerCase()}\u0000${lotCode}`;
      if (seenLots.has(lotKey)) lineErrors[line.key] = 'duplicateLot';
      else seenLots.add(lotKey);
      return;
    }
    if (!linePreview(line)?.ok) lineErrors[line.key] = 'quantity';
    else if (input.kind === 'receipt' && input.costAllowed && !validUnitCost(line.unitCost))
      lineErrors[line.key] = 'cost';
    if (
      (input.kind === 'transfer' || input.kind === 'disposal') &&
      !lineErrors[line.key] &&
      input.outOfStockProductIds?.has(line.product.id)
    )
      lineErrors[line.key] = 'notInStock';
  });

  if (formError || Object.keys(lineErrors).length)
    return { ok: false, ...(formError ? { formError } : {}), lineErrors };

  const note = input.note.trim();
  const lines = input.lines.map((line) => {
    const lotCode = line.lotCode.trim();
    const common = {
      productId: line.product!.id,
      ...(lotCode ? { lotCode } : {}),
    };
    return input.kind === 'stocktake'
      ? { ...common, countedQuantity: normalizeQuantity(line.quantity) }
      : {
          ...common,
          enteredUnit: line.unit.trim(),
          enteredQuantity: normalizeQuantity(line.quantity),
          ...(input.kind === 'receipt' && line.expiryDate ? { expiryDate: line.expiryDate } : {}),
          ...(input.kind === 'receipt' && input.costAllowed && line.unitCost.trim()
            ? { unitCostVnd: Number(line.unitCost.trim()) }
            : {}),
        };
  });
  return {
    ok: true,
    body: {
      kind: input.kind,
      warehouseId: input.warehouseId,
      ...(input.kind === 'transfer' ? { destWarehouseId: input.destWarehouseId } : {}),
      ...(note ? { note } : {}),
      lines,
    } as components['schemas']['StockDocumentBodyDto'],
  };
}
