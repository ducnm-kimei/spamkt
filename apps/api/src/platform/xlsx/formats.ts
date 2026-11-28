import { XlsxError, type XlsxLimits } from './errors.js';
import { parseXml } from './xml.js';

/** Excel allows 65,490 cell formats; more entries only serve to exhaust memory. */
const MAX_STYLE_ENTRIES = 65_536;
const BUILT_IN_DATE_RANGES = [
  [14, 17],
  [22, 22],
  [27, 36],
  [50, 58],
] as const;
const DAY_MS = 86_400_000;

/** Unterminated quotes and brackets run to the end, which keeps the scan linear. */
export function isDateFormat(code: string): boolean {
  return /[yd]/iu.test(code.replace(/"[^"]*(?:"|$)|\[[^\]]*(?:\]|$)|[\\_*][\s\S]/gu, ''));
}

/** Indexes into `cellXfs` (a cell's `s` attribute) whose number format shows a date. */
export async function readDateStyles(
  chunks: AsyncIterable<Uint8Array>,
  limits: XlsxLimits,
  deadline?: number,
): Promise<Set<number>> {
  const custom = new Map<number, boolean>();
  const cellFormats: number[] = [];
  const stack: string[] = [];
  await parseXml(
    chunks,
    {
      open(name, attrs) {
        if (stack.length === 0 && name !== 'styleSheet') throw new XlsxError('invalid_workbook');
        const parent = stack.length === 2 ? stack[1] : undefined;
        if (parent === 'numFmts' && name === 'numFmt') {
          custom.set(Number(attrs.numFmtId), isDateFormat(attrs.formatCode ?? ''));
          if (custom.size > MAX_STYLE_ENTRIES) throw new XlsxError('invalid_workbook');
        } else if (parent === 'cellXfs' && name === 'xf') {
          if (cellFormats.length >= MAX_STYLE_ENTRIES) throw new XlsxError('invalid_workbook');
          cellFormats.push(Number(attrs.numFmtId ?? 0));
        }
        stack.push(name);
      },
      close() {
        stack.pop();
      },
    },
    {
      maxTotalBytes: limits.maxPartBytes,
      maxElements: limits.maxElements,
      ...(deadline === undefined ? {} : { deadline }),
    },
  );
  const isDate = (id: number) =>
    custom.get(id) ?? BUILT_IN_DATE_RANGES.some(([from, to]) => id >= from && id <= to);
  return new Set(cellFormats.flatMap((id, index) => (isDate(id) ? [index] : [])));
}

/**
 * `YYYY-MM-DD` of a whole-day date serial, or null outside the range the date system can express.
 * A serial with a time part is not a birth date, so it is null too and the cell stays a number.
 */
export function serialToIsoDate(serial: number, date1904: boolean): string | null {
  // 1900 system: serials below 61 are shifted by Excel's fictitious 1900-02-29.
  const [epoch, min, end] = date1904
    ? ([Date.UTC(1904, 0, 1), 0, 2_957_004] as const)
    : ([Date.UTC(1899, 11, 30), 61, 2_958_466] as const);
  if (!Number.isInteger(serial) || !(serial >= min && serial < end)) return null;
  return new Date(epoch + serial * DAY_MS).toISOString().slice(0, 10);
}

/** Text of a numeric cell. Plain integers stay verbatim so long digit strings lose nothing. */
export function numberText(raw: string): string {
  if (!/^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/u.test(raw)) throw new XlsxError('invalid_workbook');
  if (/^-?\d+$/u.test(raw)) return raw;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new XlsxError('invalid_workbook');
  return String(value);
}
