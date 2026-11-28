export const XLSX_ERROR_REASONS = [
  'file_too_large',
  'not_xlsx',
  'encrypted_or_legacy',
  'corrupt_zip',
  'too_many_entries',
  'unzipped_too_large',
  'macro_enabled',
  'multiple_sheets',
  'invalid_xml',
  'invalid_workbook',
  'header_mismatch',
  'formula',
  'error_cell',
  'too_many_columns',
  'too_many_rows',
  'cell_too_long',
  'too_many_strings',
  'invalid_input',
  'write_failed',
  'invalid_character',
  'too_slow',
] as const;

export type XlsxErrorReason = (typeof XLSX_ERROR_REASONS)[number];

export class XlsxError extends Error {
  constructor(
    readonly reason: XlsxErrorReason,
    readonly row?: number,
    readonly column?: number,
  ) {
    super(`xlsx rejected: ${reason}`);
    this.name = 'XlsxError';
  }
}

export const XLSX_LIMITS = {
  maxInputBytes: 5 * 1024 * 1024,
  maxUnzippedBytes: 50 * 1024 * 1024,
  maxEntries: 200,
  maxRows: 5_000,
  maxSharedStrings: 200_000,
  maxCellChars: 32_767,
  /** Bytes of the sheet part, and separately of the shared strings part. */
  maxPartBytes: 20 * 1024 * 1024,
  /** `<row>` elements in the sheet, empty ones included. */
  maxRowElements: 20_000,
  /** `<c>` elements in the sheet, empty ones included. */
  maxCellElements: 200_000,
  /** Elements of any kind in each of the sheet, shared strings and styles parts. */
  maxElements: 2_000_000,
  /** Monotonic-clock budget for unzipping and parsing the whole workbook. */
  maxParseMs: 15_000,
} as const;

export type XlsxLimits = { readonly [K in keyof typeof XLSX_LIMITS]: number };
