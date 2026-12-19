import { productCreateSchema } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';

export interface ProductForm {
  code: string;
  name: string;
  category: string;
  kind: 'retail' | 'consumable';
  baseUnit: string;
  salePrice: string;
  units: { name: string; factor: string }[];
}

export type ProductFormField =
  | 'code'
  | 'name'
  | 'category'
  | 'kind'
  | 'baseUnit'
  | 'salePrice'
  | 'units'
  | `units.${number}.name`
  | `units.${number}.factor`;
export type ProductValidationMessage =
  | 'code'
  | 'name'
  | 'category'
  | 'kind'
  | 'baseUnit'
  | 'salePrice'
  | 'unitName'
  | 'unitFactor'
  | 'unitDuplicate'
  | 'unitsMax';
export type ProductFormErrors = Partial<Record<ProductFormField, ProductValidationMessage>>;

export function toCreateBody(form: ProductForm): components['schemas']['CreateProductBodyDto'] {
  const category = form.category.trim();
  const price = form.kind === 'retail' ? form.salePrice.trim() : '';
  return {
    code: form.code.trim(),
    name: form.name.trim(),
    kind: form.kind,
    baseUnit: form.baseUnit.trim(),
    ...(price ? { salePriceVnd: /^\d+$/.test(price) ? Number(price) : Number.NaN } : {}),
    ...(category ? { category } : {}),
    units: form.units.map(({ name, factor }) => ({ name: name.trim(), factor: factor.trim() })),
  };
}

export function toUpdateBody(
  form: ProductForm,
  expectedVersion: number,
): components['schemas']['UpdateProductBodyDto'] {
  const price = form.kind === 'retail' ? form.salePrice.trim() : '';
  const { name, category, baseUnit, units } = toCreateBody(form);
  return {
    expectedVersion,
    name,
    category: category ?? null,
    baseUnit,
    salePriceVnd: price ? (/^\d+$/.test(price) ? Number(price) : Number.NaN) : null,
    units,
  };
}

export function validateProductForm(form: ProductForm): ProductFormErrors {
  // Shared schemas validate text and numeric(14,6) factors exactly using BigInt.
  // Trimming first also makes the shared case-insensitive duplicate check match the UI contract.
  const result = productCreateSchema.safeParse(toCreateBody(form));
  const errors: ProductFormErrors = {};
  if (result.success) return errors;
  for (const issue of result.error.issues) {
    const [field, index, member] = issue.path;
    if (field === 'units') {
      if (typeof index === 'number' && (member === 'name' || member === 'factor')) {
        errors[`units.${index}.${member}`] = member === 'name' ? 'unitName' : 'unitFactor';
      } else {
        errors.units = issue.code === 'too_big' ? 'unitsMax' : 'unitDuplicate';
      }
    } else if (field === 'salePriceVnd') {
      errors.salePrice = 'salePrice';
    } else if (
      field === 'code' ||
      field === 'name' ||
      field === 'category' ||
      field === 'kind' ||
      field === 'baseUnit'
    ) {
      errors[field] = field;
    }
  }
  return errors;
}

export function conversionHint(unit: { name: string; factor: string }, baseUnit: string): string {
  return `1 ${unit.name.trim()} = ${unit.factor.trim()} ${baseUnit.trim()}`;
}
