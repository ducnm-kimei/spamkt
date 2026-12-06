import {
  MIN_LEVELS_MAX_LINES,
  minLevelsPutBodySchema,
  minQuantitySchema,
  type MinLevelsPutBody,
} from '@spamkt/shared';

type LevelDraft = MinLevelsPutBody['levels'][number] & { key: string };
export type MinLevelFormError =
  | 'warehouse'
  | 'noLevels'
  | 'tooManyLevels'
  | 'product'
  | 'duplicateProduct'
  | 'quantity'
  | 'version';

/** API minimum ("10.500") as editor text ("10,500"): the dot form reads as digit grouping and is refused. */
export const minimumInput = (canonical: string) => canonical.replace('.', ',');

function minimum(value: string): string | null {
  const text = value.trim();
  if (/^\d{1,3}\.\d{3}$/.test(text) && !text.startsWith('0.')) return null;
  const decimal = text.replace(',', '.').replace(/^\./, '0.');
  if (!minQuantitySchema.safeParse(decimal).success) return null;
  const [whole = '', fraction = ''] = decimal.split('.');
  return `${whole.replace(/^0+(?=\d)/, '')}.${fraction.padEnd(3, '0')}`;
}

export function buildMinLevelsBody(input: {
  warehouseId: string;
  levels: readonly LevelDraft[];
}):
  { ok: true; body: MinLevelsPutBody } | { ok: false; errors: Record<string, MinLevelFormError> } {
  const errors: Record<string, MinLevelFormError> = {};
  const warehouseId = input.warehouseId.toLowerCase();
  const shape = minLevelsPutBodySchema.shape;
  if (!shape.warehouseId.safeParse(warehouseId).success) errors.warehouseId = 'warehouse';
  if (!input.levels.length) errors.levels = 'noLevels';
  if (input.levels.length > MIN_LEVELS_MAX_LINES) errors.levels = 'tooManyLevels';
  const seen = new Set<string>();
  const levels = input.levels.map((row) => {
    const productId = row.productId.toLowerCase();
    const expectedVersion = row.expectedVersion;
    if (!shape.warehouseId.safeParse(productId).success) errors[`${row.key}.productId`] = 'product';
    else if (seen.has(productId)) errors[`${row.key}.productId`] = 'duplicateProduct';
    seen.add(productId);
    const minQuantity = row.minQuantity === null ? null : minimum(row.minQuantity);
    if (row.minQuantity !== null && minQuantity === null)
      errors[`${row.key}.minQuantity`] = 'quantity';
    if (
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < (row.minQuantity === null ? 1 : 0)
    )
      errors[`${row.key}.expectedVersion`] = 'version';
    return { productId, minQuantity, expectedVersion };
  });
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, body: minLevelsPutBodySchema.parse({ warehouseId, levels }) };
}
