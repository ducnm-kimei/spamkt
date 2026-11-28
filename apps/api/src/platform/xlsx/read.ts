import { XLSX_LIMITS, type XlsxLimits } from './errors.js';
import { readDateStyles } from './formats.js';
import { openXlsxPackage } from './package.js';
import { readSheet, type XlsxRow } from './sheet.js';
import { readSharedStrings } from './strings.js';

export type { XlsxCell, XlsxCellKind, XlsxRow } from './sheet.js';

/**
 * Reads the only sheet of an untrusted workbook as text: nothing is evaluated and formulas are
 * refused. Rows are returned only after every part has been read to the end without an error.
 */
export async function readXlsx(
  input: Uint8Array,
  options: { headers: readonly string[]; limits?: Partial<XlsxLimits> },
): Promise<{ rows: XlsxRow[] }> {
  const limits: XlsxLimits = { ...XLSX_LIMITS, ...options.limits };
  // One monotonic budget for the whole read; it starts before unzipping so that time counts too.
  const deadline = performance.now() + limits.maxParseMs;
  const { zip, sheetPath, sharedStringsPath, stylesPath, date1904 } = await openXlsxPackage(
    input,
    limits,
  );
  const sharedStrings = sharedStringsPath
    ? await readSharedStrings(zip.read(sharedStringsPath), limits, deadline)
    : [];
  const dateStyles = stylesPath
    ? await readDateStyles(zip.read(stylesPath), limits, deadline)
    : new Set<number>();
  const rows = await readSheet(zip.read(sheetPath), {
    headers: options.headers,
    sharedStrings,
    dateStyles,
    date1904,
    limits,
    deadline,
  });
  return { rows };
}
