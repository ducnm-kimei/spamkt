import {
  convertToBaseQuantity,
  PURCHASE_ORDER_LINES_MAX,
  purchaseOrderCreateSchema,
  purchaseOrderUpdateSchema,
} from '@spamkt/shared';
import type { components, operations } from '@/lib/api/schema';
import { unitOptions } from './document-form';

export type PurchaseOrderDetail =
  operations['getPurchaseOrder']['responses'][200]['content']['application/json'];
export type PurchaseOrderCreateBody =
  operations['createPurchaseOrder']['requestBody']['content']['application/json'];
export type PurchaseOrderUpdateBody =
  operations['updatePurchaseOrder']['requestBody']['content']['application/json'];
export type PurchaseOrderCatalogs = {
  products: components['schemas']['ProductDto'][];
  suppliers: components['schemas']['SupplierDto'][];
  warehouses: components['schemas']['WarehouseDto'][];
};
export type PurchaseOrderLineDraft = {
  key: string;
  productId: string;
  unit: string;
  factor: string;
  quantity: string;
};
export type PurchaseOrderDraft = {
  supplierId: string;
  warehouseId: string;
  note: string;
  lines: PurchaseOrderLineDraft[];
};
export type PurchaseOrderFormError =
  | 'supplier'
  | 'supplierArchived'
  | 'warehouse'
  | 'warehouseArchived'
  | 'product'
  | 'productArchived'
  | 'duplicateProduct'
  | 'unit'
  | 'unitChanged'
  | 'quantity'
  | 'noLines'
  | 'tooManyLines'
  | 'note'
  | 'version'
  | 'noChanges'
  | 'notEditable';
export type PurchaseOrderFormErrors = Record<string, PurchaseOrderFormError>;
type Result<T> = { ok: true; body: T } | { ok: false; errors: PurchaseOrderFormErrors };

export const newPurchaseOrderLine = (key: string): PurchaseOrderLineDraft => ({
  key,
  productId: '',
  unit: '',
  factor: '',
  quantity: '',
});

export function purchaseOrderDraft(order: PurchaseOrderDetail): PurchaseOrderDraft {
  return {
    supplierId: order.supplierId,
    warehouseId: order.warehouseId,
    note: order.note ?? '',
    lines: order.lines.map((line) => ({
      key: line.id,
      productId: line.productId,
      unit: line.orderedUnit,
      factor: line.orderedUnitFactor,
      // API decimals are canonical, not user-entered thousands separators.
      quantity: line.orderedEnteredQuantity.replace('.', ','),
    })),
  };
}

function quantityInput(value: string): string | null {
  const trimmed = value.trim();
  if (/^\d{1,3}(?:\.\d{3})+$/.test(trimmed) && !/^0\.\d{3}$/.test(trimmed)) return null;
  if (!/^(?:\d{1,11}(?:[.,]\d{1,3})?|[.,]\d{1,3})$/.test(trimmed)) return null;
  const decimal = trimmed.replace(',', '.');
  return decimal.startsWith('.') ? `0${decimal}` : decimal;
}

export function purchaseOrderPreview(line: PurchaseOrderLineDraft) {
  const quantity = quantityInput(line.quantity);
  return convertToBaseQuantity(quantity ?? '', line.factor);
}

const decimalKey = (value: string) => {
  const [integer = '', fraction = ''] = value.split('.');
  return `${integer.replace(/^0+(?=\d)/, '') || '0'}.${fraction.replace(/0+$/, '')}`;
};
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function purchaseOrderUnitIsCurrent(
  line: PurchaseOrderLineDraft,
  product: PurchaseOrderCatalogs['products'][number] | null,
): boolean {
  const unit = unitOptions(product).find((u) => sameId(u.name, line.unit));
  return !!unit && decimalKey(unit.factor) === decimalKey(line.factor);
}

function checkedLines(input: PurchaseOrderDraft, catalogs: PurchaseOrderCatalogs) {
  const errors: PurchaseOrderFormErrors = {};
  if (input.lines.length === 0) errors.lines = 'noLines';
  if (input.lines.length > PURCHASE_ORDER_LINES_MAX) errors.lines = 'tooManyLines';
  const seen = new Set<string>();
  const lines = input.lines.map((line) => {
    const product = catalogs.products.find((p) => sameId(p.id, line.productId));
    if (
      !product ||
      !purchaseOrderCreateSchema.shape.lines.element.shape.productId.safeParse(line.productId)
        .success
    ) {
      errors[`${line.key}.productId`] = 'product';
    } else if (product.status !== 'active') {
      errors[`${line.key}.productId`] = 'productArchived';
    } else if (seen.has(line.productId.toLowerCase())) {
      errors[`${line.key}.productId`] = 'duplicateProduct';
    } else {
      seen.add(line.productId.toLowerCase());
      const unit = unitOptions(product).find((u) => sameId(u.name, line.unit));
      if (!unit) errors[`${line.key}.unit`] = 'unit';
      else if (!purchaseOrderUnitIsCurrent(line, product))
        errors[`${line.key}.unit`] = 'unitChanged';
      else if (!purchaseOrderPreview(line).ok) errors[`${line.key}.quantity`] = 'quantity';
    }
    return {
      productId: line.productId,
      enteredUnit: line.unit,
      enteredQuantity: quantityInput(line.quantity) ?? '',
    };
  });
  return { errors, lines };
}

export function buildPurchaseOrderCreate(
  input: PurchaseOrderDraft,
  catalogs: PurchaseOrderCatalogs,
): Result<PurchaseOrderCreateBody> {
  const { errors, lines } = checkedLines(input, catalogs);
  const supplier = catalogs.suppliers.find((s) => sameId(s.id, input.supplierId));
  const warehouse = catalogs.warehouses.find((w) => sameId(w.id, input.warehouseId));
  if (!supplier || !purchaseOrderCreateSchema.shape.supplierId.safeParse(input.supplierId).success)
    errors.supplierId = 'supplier';
  else if (supplier.status !== 'active') errors.supplierId = 'supplierArchived';
  if (
    !warehouse ||
    !purchaseOrderCreateSchema.shape.warehouseId.safeParse(input.warehouseId).success
  )
    errors.warehouseId = 'warehouse';
  else if (warehouse.status !== 'active') errors.warehouseId = 'warehouseArchived';
  const note = input.note === '' ? undefined : input.note;
  if (!purchaseOrderCreateSchema.shape.note.safeParse(note).success) errors.note = 'note';
  if (Object.keys(errors).length) return { ok: false, errors };
  const body = {
    supplierId: input.supplierId,
    warehouseId: input.warehouseId,
    ...(note === undefined ? {} : { note }),
    lines,
  };
  if (!purchaseOrderCreateSchema.safeParse(body).success)
    return { ok: false, errors: { form: 'quantity' } };
  return { ok: true, body };
}

export function buildPurchaseOrderUpdate(
  input: PurchaseOrderDraft,
  order: PurchaseOrderDetail,
  catalogs: PurchaseOrderCatalogs,
): Result<PurchaseOrderUpdateBody> {
  if (order.status !== 'draft') return { ok: false, errors: { form: 'notEditable' } };
  if (!purchaseOrderUpdateSchema.shape.expectedVersion.safeParse(order.version).success)
    return { ok: false, errors: { form: 'version' } };
  const linesChanged =
    input.lines.length !== order.lines.length ||
    input.lines.some((line, index) => {
      const old = order.lines[index]!;
      const quantity = quantityInput(line.quantity);
      return (
        !sameId(line.productId, old.productId) ||
        !sameId(line.unit, old.orderedUnit) ||
        quantity === null ||
        decimalKey(quantity) !== decimalKey(old.orderedEnteredQuantity) ||
        decimalKey(line.factor) !== decimalKey(old.orderedUnitFactor)
      );
    });
  const noteChanged = input.note !== (order.note ?? '');
  if (!linesChanged && !noteChanged) return { ok: false, errors: { form: 'noChanges' } };
  const { errors, lines } = linesChanged
    ? checkedLines(input, catalogs)
    : { errors: {} as PurchaseOrderFormErrors, lines: [] };
  const note = input.note === '' ? null : input.note;
  if (noteChanged && !purchaseOrderUpdateSchema.shape.note.safeParse(note).success)
    errors.note = 'note';
  if (Object.keys(errors).length) return { ok: false, errors };
  const body = {
    expectedVersion: order.version,
    ...(noteChanged ? { note } : {}),
    ...(linesChanged ? { lines } : {}),
  };
  if (!purchaseOrderUpdateSchema.safeParse(body).success)
    return { ok: false, errors: { form: 'quantity' } };
  return { ok: true, body };
}
