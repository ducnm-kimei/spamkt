// S25-04a: pure planner of the product import with opening stock (no I/O); preview and confirm
// both run it. Rows are text in the column order of PRODUCT_IMPORT_HEADERS. Pass 1 judges every
// row alone, pass 2 merges the accepted rows of one product code (first non-blank cell wins).
import { createHash } from 'node:crypto';
import {
  isWellFormedText,
  MAX_UNIT_PRICE_VND,
  type ProductImportRowError,
  receiptLotCode,
  STOCK_LINES_MAX,
  stockReceiptLineSchema,
} from '@spamkt/shared';
import type { XlsxRow } from '../../../platform/xlsx/read.js';
import { AMBIGUOUS_NAME, importKey } from '../../customer/import/import-rows.js';
import { type Coverage, covers } from '../inventory-access.js';

export type ExistingProduct = {
  id: string;
  code: string;
  name: string;
  category: string | null;
  kind: 'retail' | 'consumable';
  baseUnit: string;
  salePriceVnd: number | null;
  status: 'active' | 'archived';
  version: number;
};
export type ProductImportContext = {
  /** productKey(code) -> product of the tenant (active and archived). */
  products: ReadonlyMap<string, ExistingProduct>;
  /** importKey(name) -> warehouse id or AMBIGUOUS_NAME (ACTIVE warehouses only). */
  warehouses: ReadonlyMap<string, string>;
  warehouseBranch: ReadonlyMap<string, string>;
  /** Branches whose unit cost the importer may enter; null: no cost permission at all. */
  costCoverage: Coverage | null;
};
export type PlannedProduct = {
  key: string;
  code: string;
  name: string;
  category: string | null;
  kind: 'retail' | 'consumable';
  baseUnit: string;
  salePriceVnd: number | null;
  existing?: ExistingProduct;
  /** Only when an existing product really changes. */
  next?: { name: string; category: string | null; salePriceVnd: number | null };
};
export type PlannedStockLine = {
  row: number;
  key: string;
  warehouseId: string;
  quantity: string;
  lotCode: string;
  expiryDate: string | null;
  unitCostVnd: number | null;
};
export type PlannedDocument = { warehouseId: string; chunk: number; lines: PlannedStockLine[] };
export type ProductImportPlan = {
  entries: Array<{ row: number; code?: ProductImportRowError }>;
  products: PlannedProduct[];
  lines: PlannedStockLine[];
  documents: PlannedDocument[];
  counts: {
    valid: number;
    invalid: number;
    newProducts: number;
    existingProducts: number;
    stockLines: number;
    documents: number;
    linesWithoutCost: number;
  };
  contentSha256: string;
};

const COLUMNS = 11;
const PRICE = /^(?:\d{1,12}|\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+)$/u;
const QUANTITY = /^\d+(?:\.\d{1,3})?$/u;
const ZERO = /^0+(?:\.0{1,3})?$/u;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.0+)?Z?)?$/u;
const VN_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u;
const SAMPLE_PRODUCT = '0198b0f0-0000-7000-8000-000000000001';
const KINDS = new Map<string, 'retail' | 'consumable'>([
  ['retail', 'retail'],
  ['consumable', 'consumable'],
  [importKey('bán lẻ'), 'retail'],
  [importKey('tiêu hao'), 'consumable'],
]);

const textOf = (row: XlsxRow, column: number): string => {
  const cell = row.cells[column];
  return cell === undefined || cell.kind === 'empty' ? '' : cell.text.normalize('NFC').trim();
};
const textOk = (text: string, max: number) =>
  [...text].length <= max && isWellFormedText(text) && !text.includes('\u0000');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const cellsOf = (row: XlsxRow): string[] =>
  Array.from({ length: COLUMNS }, (_, i) => textOf(row, i));
const isBlankRow = (cells: readonly string[]) => cells.every((text) => text === '');

export const productKey = (code: string): string => code.normalize('NFC').trim().toLowerCase();

/** Distinct product keys of the non-blank code cells, in order of first appearance. */
export function productCodesOf(rows: readonly XlsxRow[]): string[] {
  const keys = new Set<string>();
  for (const row of rows) {
    const code = textOf(row, 0);
    if (code !== '') keys.add(productKey(code));
  }
  return [...keys];
}

/** Hash of the file content (non-blank rows, 11 cell texts each), blind to row numbers. */
export function contentHashOf(rows: readonly XlsxRow[]): string {
  const content: string[][] = [];
  for (const row of rows) {
    const cells = cellsOf(row);
    if (!isBlankRow(cells)) content.push(cells);
  }
  return sha256(JSON.stringify(content));
}

/** Idempotency key of one receipt document of an import. */
export const documentKeyOf = (contentSha256: string, warehouseId: string, chunk: number): string =>
  `pi-${sha256(`${contentSha256}|${warehouseId.toLowerCase()}|${chunk}`)}`;

/** Scaled (3 decimals) integer of a quantity text that already matched QUANTITY. */
function scaledQuantityOf(text: string): bigint {
  const [whole = '0', fraction = ''] = text.split('.');
  return BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'));
}
/** Exact decimal text of a scaled quantity, without trailing zeros ('3.5', '3'). */
function formatScaledQuantity(scaled: bigint): string {
  const whole = scaled / 1000n;
  const fraction = String(scaled % 1000n)
    .padStart(3, '0')
    .replace(/0+$/u, '');
  return fraction === '' ? String(whole) : `${whole}.${fraction}`;
}

/** undefined: invalid; null: blank. */
function moneyOf(text: string): number | null | undefined {
  if (text === '') return null;
  if (!PRICE.test(text)) return undefined;
  const value = Number(text.replaceAll(/[.,]/gu, ''));
  return Number.isSafeInteger(value) && value <= MAX_UNIT_PRICE_VND ? value : undefined;
}

/** undefined: invalid; null: blank. */
function expiryOf(text: string): string | null | undefined {
  if (text === '') return null;
  let year: number;
  let month: number;
  let day: number;
  const iso = ISO_DATE.exec(text);
  const vn = iso === null ? VN_DATE.exec(text) : null;
  if (iso !== null) [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (vn !== null) [year, month, day] = [Number(vn[3]), Number(vn[2]), Number(vn[1])];
  else return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 1000 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return undefined;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

type Kind = 'retail' | 'consumable';
type Line = {
  row: number;
  code?: ProductImportRowError;
  codeText: string;
  key: string;
  name: string;
  category: string;
  kind: Kind | null;
  unit: string;
  price: number | null;
  stock: Omit<PlannedStockLine, 'row' | 'key'> | null;
};

/** One data row: the first failing rule wins. */
function parseLine(row: XlsxRow, ctx: ProductImportContext): Line {
  const cells = cellsOf(row);
  const at = (column: number) => cells[column] ?? '';
  const [codeText, name, category, kindText, unit] = [at(0), at(1), at(2), at(3), at(4)];
  const [priceText, warehouseText, quantityText] = [at(5), at(6), at(7)];
  const [costText, lotText, expiryText] = [at(8), at(9), at(10)];
  const line: Line = {
    row: row.rowNumber,
    codeText,
    key: productKey(codeText),
    name,
    category,
    kind: null,
    unit,
    price: null,
    stock: null,
  };
  const fail = (code: ProductImportRowError): Line => ({ ...line, code });
  if (codeText === '' || !textOk(codeText, 40)) return fail('code_invalid');
  if (!textOk(name, 200)) return fail('name_invalid');
  if (!textOk(category, 60)) return fail('category_invalid');
  let kind: Kind | null = null;
  if (kindText !== '') {
    kind = KINDS.get(importKey(kindText)) ?? null;
    if (kind === null) return fail('kind_invalid');
  }
  if (!textOk(unit, 20)) return fail('base_unit_invalid');
  const price = moneyOf(priceText);
  if (price === undefined) return fail('price_invalid');
  const parsed = { ...line, kind, price };

  const fields = [warehouseText, costText, lotText, expiryText];
  let quantity = '0';
  if (quantityText !== '') {
    quantity = quantityText;
    const zero = ZERO.test(quantityText);
    const ok =
      QUANTITY.test(quantityText) &&
      (zero ||
        stockReceiptLineSchema.safeParse({
          productId: SAMPLE_PRODUCT,
          enteredUnit: 'x',
          enteredQuantity: quantityText,
        }).success);
    if (!ok) return { ...parsed, code: 'quantity_invalid' };
    if (zero) quantity = '0';
  }
  if (quantity === '0') {
    return fields.some((text) => text !== '') ? { ...parsed, code: 'quantity_invalid' } : parsed;
  }
  if (warehouseText === '') return { ...parsed, code: 'warehouse_required' };
  const warehouseId = ctx.warehouses.get(importKey(warehouseText));
  if (warehouseId === undefined) return { ...parsed, code: 'warehouse_not_found' };
  if (warehouseId === AMBIGUOUS_NAME) return { ...parsed, code: 'warehouse_ambiguous' };
  const cost = moneyOf(costText);
  if (cost === undefined) return { ...parsed, code: 'cost_invalid' };
  if (lotText !== '' && !receiptLotCode.safeParse(lotText).success)
    return { ...parsed, code: 'lot_invalid' };
  const expiry = expiryOf(expiryText);
  if (expiry === undefined) return { ...parsed, code: 'expiry_invalid' };
  if (cost !== null) {
    const branch = ctx.warehouseBranch.get(warehouseId) ?? null;
    if (ctx.costCoverage === null || !covers(ctx.costCoverage, branch))
      return { ...parsed, code: 'cost_forbidden' };
  }
  return {
    ...parsed,
    stock: { warehouseId, quantity, lotCode: lotText, expiryDate: expiry, unitCostVnd: cost },
  };
}

type Merged = {
  name: string;
  category: string;
  kind: Kind | null;
  unit: string;
  price: number | null;
};

/** Pass 2 on the rows of one product code; marks rejected rows and returns the merged cells. */
function mergeGroup(group: Line[], existing: ExistingProduct | undefined): Merged | null {
  if (existing?.status === 'archived') {
    for (const line of group) line.code = 'product_archived';
    return null;
  }
  const acc: Merged = { name: '', category: '', kind: null, unit: '', price: null };
  let accepted = 0;
  for (const line of group) {
    if (existing !== undefined && line.kind !== null && line.kind !== existing.kind) {
      line.code = 'kind_mismatch';
    } else if (
      existing !== undefined &&
      line.unit !== '' &&
      importKey(line.unit) !== importKey(existing.baseUnit)
    ) {
      line.code = 'base_unit_mismatch';
    } else if (
      (line.name !== '' && acc.name !== '' && line.name !== acc.name) ||
      (line.category !== '' && acc.category !== '' && line.category !== acc.category) ||
      (line.kind !== null && acc.kind !== null && line.kind !== acc.kind) ||
      (line.unit !== '' && acc.unit !== '' && importKey(line.unit) !== importKey(acc.unit)) ||
      (line.price !== null && acc.price !== null && line.price !== acc.price)
    ) {
      line.code = 'product_conflict';
    } else {
      const kind = line.kind ?? acc.kind ?? existing?.kind ?? null;
      if (kind === 'consumable' && (line.price ?? acc.price) !== null) {
        line.code = 'price_on_consumable';
      }
    }
    if (line.code !== undefined) continue;
    accepted += 1;
    if (acc.name === '') acc.name = line.name;
    if (acc.category === '') acc.category = line.category;
    acc.kind ??= line.kind;
    if (acc.unit === '') acc.unit = line.unit;
    acc.price ??= line.price;
  }
  if (accepted === 0) return null;
  if (existing === undefined) {
    const missing: ProductImportRowError | null =
      acc.name === ''
        ? 'name_invalid'
        : acc.kind === null
          ? 'kind_invalid'
          : acc.unit === ''
            ? 'base_unit_invalid'
            : null;
    if (missing !== null) {
      for (const line of group) if (line.code === undefined) line.code = missing;
      return null;
    }
  }
  return acc;
}

export function planProductImport(
  rows: readonly XlsxRow[],
  ctx: ProductImportContext,
): ProductImportPlan {
  const lines: Line[] = [];
  for (const row of rows) {
    if (isBlankRow(cellsOf(row))) continue;
    lines.push(parseLine(row, ctx));
  }

  const groups = new Map<string, Line[]>();
  for (const line of lines) {
    if (line.code !== undefined) continue;
    groups.set(line.key, [...(groups.get(line.key) ?? []), line]);
  }

  const products: PlannedProduct[] = [];
  for (const [key, group] of groups) {
    const existing = ctx.products.get(key);
    const merged = mergeGroup(group, existing);
    if (merged === null) continue;
    if (existing === undefined) {
      products.push({
        key,
        code: group.find((line) => line.code === undefined)!.codeText,
        name: merged.name,
        category: merged.category === '' ? null : merged.category,
        kind: merged.kind!,
        baseUnit: merged.unit,
        salePriceVnd: merged.price,
      });
      continue;
    }
    const name = merged.name === '' ? existing.name : merged.name;
    const category = merged.category === '' ? existing.category : merged.category;
    const salePriceVnd = merged.price ?? existing.salePriceVnd;
    const changed =
      name !== existing.name ||
      category !== existing.category ||
      salePriceVnd !== existing.salePriceVnd;
    products.push({
      key,
      code: existing.code,
      name,
      category,
      kind: existing.kind,
      baseUnit: existing.baseUnit,
      salePriceVnd,
      existing,
      ...(changed ? { next: { name, category, salePriceVnd } } : {}),
    });
  }

  const stockLines: PlannedStockLine[] = [];
  const byWarehouse = new Map<string, PlannedStockLine[]>();
  // Rows of one explicit lot with the same product, warehouse, expiry and cost become ONE line
  // (the ledger rejects two lines of one lot in a document); blank-lot rows each keep a line.
  const merged = new Map<string, { planned: PlannedStockLine; scaled: bigint }>();
  for (const line of lines) {
    if (line.code !== undefined || line.stock === null) continue;
    const planned: PlannedStockLine = { row: line.row, key: line.key, ...line.stock };
    if (planned.lotCode !== '') {
      const mergeKey = JSON.stringify([
        planned.key,
        planned.warehouseId,
        planned.lotCode,
        planned.expiryDate,
        planned.unitCostVnd,
      ]);
      const earlier = merged.get(mergeKey);
      if (earlier !== undefined) {
        const sum = earlier.scaled + scaledQuantityOf(planned.quantity);
        const quantity = formatScaledQuantity(sum);
        const fits = stockReceiptLineSchema.safeParse({
          productId: SAMPLE_PRODUCT,
          enteredUnit: 'x',
          enteredQuantity: quantity,
        }).success;
        if (!fits) {
          line.code = 'quantity_invalid';
          continue;
        }
        earlier.scaled = sum;
        earlier.planned.quantity = quantity;
        continue;
      }
      merged.set(mergeKey, { planned, scaled: scaledQuantityOf(planned.quantity) });
    }
    stockLines.push(planned);
    byWarehouse.set(planned.warehouseId, [
      ...(byWarehouse.get(planned.warehouseId) ?? []),
      planned,
    ]);
  }
  const documents: PlannedDocument[] = [];
  for (const [warehouseId, list] of byWarehouse) {
    for (let at = 0, chunk = 0; at < list.length; at += STOCK_LINES_MAX, chunk += 1)
      documents.push({ warehouseId, chunk, lines: list.slice(at, at + STOCK_LINES_MAX) });
  }

  const entries = lines.map((line) =>
    line.code === undefined ? { row: line.row } : { row: line.row, code: line.code },
  );
  const invalid = lines.filter((line) => line.code !== undefined).length;
  const counts = {
    valid: lines.length - invalid,
    invalid,
    newProducts: products.filter((p) => p.existing === undefined).length,
    existingProducts: products.filter((p) => p.existing !== undefined).length,
    stockLines: stockLines.length,
    documents: documents.length,
    linesWithoutCost: stockLines.filter((line) => line.unitCostVnd === null).length,
  };
  return {
    entries,
    products,
    lines: stockLines,
    documents,
    counts,
    contentSha256: contentHashOf(rows),
  };
}
