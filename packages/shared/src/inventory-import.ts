// S25-04: product import with opening stock (xlsx): contracts of the preview and the status.
import { z } from 'zod';

/** Template header row of the import file, in order. */
export const PRODUCT_IMPORT_HEADERS = [
  'Mã sản phẩm',
  'Tên sản phẩm',
  'Nhóm',
  'Loại (retail = bán lẻ, consumable = tiêu hao)',
  'Đơn vị gốc',
  'Giá bán (chỉ retail, VND)',
  'Tên kho',
  'Số lượng tồn đầu kỳ (đơn vị gốc, tối đa 3 số lẻ)',
  'Giá vốn đơn vị tồn đầu kỳ (VND)',
  'Số lô (để trống = tự sinh)',
  'Hạn dùng (dd/mm/yyyy)',
] as const;

export const PRODUCT_IMPORT_ROW_ERRORS = [
  'code_invalid',
  'name_invalid',
  'category_invalid',
  'kind_invalid',
  'base_unit_invalid',
  'price_invalid',
  'price_on_consumable',
  'quantity_invalid',
  'warehouse_required',
  'warehouse_not_found',
  'warehouse_ambiguous',
  'cost_invalid',
  'cost_forbidden',
  'lot_invalid',
  'expiry_invalid',
  'product_archived',
  'kind_mismatch',
  'base_unit_mismatch',
  'product_conflict',
] as const;
export type ProductImportRowError = (typeof PRODUCT_IMPORT_ROW_ERRORS)[number];

export const PRODUCT_IMPORT_ERRORS_MAX = 500;
export const PRODUCT_IMPORTS_PER_DAY = 20;
/** Reason code and note of every opening stock receipt this import creates. */
export const PRODUCT_IMPORT_OPENING_REASON = 'opening_stock';
export const PRODUCT_IMPORT_OPENING_NOTE = 'Tồn đầu kỳ';

export const PRODUCT_IMPORT_ERROR_CODES = {
  IMPORT_ALREADY_APPLIED: 'IMPORT_ALREADY_APPLIED',
  IMPORT_NOTHING_TO_APPLY: 'IMPORT_NOTHING_TO_APPLY',
} as const;

const importCount = z.int().min(0);
// The real sheet row number (header = 1); blank rows may sit between the data rows.
const importRow = z.int().min(2).max(1_048_576);

export const productImportRowErrorSchema = z.strictObject({
  row: importRow,
  code: z.enum(PRODUCT_IMPORT_ROW_ERRORS),
});
export type ProductImportRowErrorItem = z.infer<typeof productImportRowErrorSchema>;

export const productImportSummarySchema = z.strictObject({
  valid: importCount,
  invalid: importCount,
  newProducts: importCount,
  existingProducts: importCount,
  stockLines: importCount,
  documents: importCount,
  linesWithoutCost: importCount,
  repeatOpeningWarehouses: importCount,
});
export type ProductImportSummary = z.infer<typeof productImportSummarySchema>;

/** POST answer: the preview of an uploaded file, before anything is written. */
export const productImportPreviewSchema = z.strictObject({
  id: z.uuid(),
  status: z.literal('previewed'),
  rowCount: importCount,
  summary: productImportSummarySchema,
  errors: z.array(productImportRowErrorSchema).max(PRODUCT_IMPORT_ERRORS_MAX),
  fileExpiresAt: z.iso.datetime(),
});
export type ProductImportPreview = z.infer<typeof productImportPreviewSchema>;

/** GET and confirm answer. */
export const productImportStatusSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(['previewed', 'completed', 'expired']),
  rowCount: importCount,
  summary: productImportSummarySchema,
  processedRows: importCount,
  created: importCount,
  updated: importCount,
  invalid: importCount,
  documents: importCount,
  stockLines: importCount,
  errors: z.array(productImportRowErrorSchema).max(PRODUCT_IMPORT_ERRORS_MAX),
  createdAt: z.iso.datetime(),
  confirmedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  fileExpiresAt: z.iso.datetime(),
});
export type ProductImportStatus = z.infer<typeof productImportStatusSchema>;
