import { XlsxError, type XlsxLimits } from './errors.js';
import { numberText, serialToIsoDate } from './formats.js';
import { appendBounded, decodeXstring, hasInvalidCharacter, stringCollector } from './strings.js';
import { parseXml } from './xml.js';

export type XlsxCellKind = 'empty' | 'text' | 'number' | 'date' | 'boolean';
export interface XlsxCell {
  text: string;
  kind: XlsxCellKind;
}
export interface XlsxRow {
  rowNumber: number;
  cells: XlsxCell[];
}
export interface XlsxSheetContext {
  headers: readonly string[];
  sharedStrings: readonly string[];
  dateStyles: ReadonlySet<number>;
  date1904: boolean;
  limits: XlsxLimits;
  /** Epoch milliseconds after which parsing fails with `too_slow`. */
  deadline?: number;
}

const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const CELL_TYPES = new Set(['n', 's', 'inlineStr', 'str', 'd', 'b', 'e']);

interface PendingCell {
  column: number;
  type: string;
  style: number;
  /** Raw text of `<v>`; null until the element appears. */
  value: string | null;
  inline: ReturnType<typeof stringCollector> | null;
}

function invalid(row?: number, column?: number): never {
  throw new XlsxError('invalid_workbook', row, column);
}

const normalizeHeader = (value: string) => value.normalize('NFC').trim();

function columnNumber(letters: string): number {
  let column = 0;
  for (const letter of letters) column = column * 26 + letter.charCodeAt(0) - 64;
  return column;
}

function rowNumberOf(ref: string | undefined, previous: number): number {
  if (ref !== undefined && !/^\d+$/u.test(ref)) invalid();
  const number = ref === undefined ? previous + 1 : Number(ref);
  // `previous` starts at 0, so this also refuses row 0.
  if (number <= previous || number > MAX_ROW) invalid();
  return number;
}

function columnOf(ref: string | undefined, rowNumber: number, previous: number): number {
  let column = previous + 1;
  if (ref !== undefined) {
    const match = /^([A-Z]{1,3})([1-9]\d*)$/u.exec(ref);
    if (!match || Number(match[2]) !== rowNumber) invalid(rowNumber);
    column = columnNumber(match[1]!);
  }
  if (column <= previous || column > MAX_COLUMN) invalid(rowNumber);
  return column;
}

function cellValue(cell: PendingCell, rowNumber: number, context: XlsxSheetContext): XlsxCell {
  const { type, column, value: raw } = cell;
  if (type === 'e') throw new XlsxError('error_cell', rowNumber, column);
  let text = '';
  let kind: XlsxCellKind = 'text';
  if (type === 'inlineStr') text = cell.inline?.value() ?? '';
  else if (raw !== null) {
    if (type === 's') {
      const shared = /^\d+$/u.test(raw) ? context.sharedStrings[Number(raw)] : undefined;
      text = shared ?? invalid(rowNumber, column);
    } else if (type === 'str' || type === 'd') text = decodeXstring(raw);
    else if (raw !== '' && type === 'b') {
      if (raw !== '0' && raw !== '1') invalid(rowNumber, column);
      text = raw === '1' ? 'TRUE' : 'FALSE';
      kind = 'boolean';
    } else if (raw !== '') {
      try {
        text = numberText(raw);
      } catch {
        invalid(rowNumber, column);
      }
      kind = 'number';
      const date = context.dateStyles.has(cell.style)
        ? serialToIsoDate(Number(raw), context.date1904)
        : null;
      if (date !== null) {
        text = date;
        kind = 'date';
      }
    }
  }
  if (hasInvalidCharacter(text)) throw new XlsxError('invalid_character', rowNumber, column);
  if (text.length > context.limits.maxCellChars)
    throw new XlsxError('cell_too_long', rowNumber, column);
  return text === '' ? { text, kind: 'empty' } : { text, kind };
}

/** Reads the data rows under the header row. Throwing from a handler stops reading the stream. */
export async function readSheet(
  chunks: AsyncIterable<Uint8Array>,
  context: XlsxSheetContext,
): Promise<XlsxRow[]> {
  const { limits } = context;
  const headers = context.headers.map(normalizeHeader);
  const rows: XlsxRow[] = [];
  const found = headers.map(() => '');
  const stack: string[] = [];
  let rowNumber = 0;
  let rowCount = 0;
  /** Every `<row>` and `<c>` of sheetData, empty ones included. */
  let rowElements = 0;
  let cellElements = 0;
  let column = 0;
  let inRow = false;
  /** Cells of the current data row, allocated at its first non-empty cell. */
  let cells: XlsxCell[] | null = null;
  let cell: PendingCell | null = null;

  const keep = (at: number, result: XlsxCell) => {
    if (result.kind === 'empty') return;
    const outside = at > headers.length;
    if (rowCount === 1) {
      if (outside) throw new XlsxError('header_mismatch', rowNumber, at);
      found[at - 1] = result.text;
      return;
    }
    if (outside) throw new XlsxError('too_many_columns', rowNumber, at);
    if (!cells) {
      if (rows.length >= limits.maxRows) throw new XlsxError('too_many_rows', rowNumber);
      cells = headers.map(() => ({ text: '', kind: 'empty' }));
      rows.push({ rowNumber, cells });
    }
    cells[at - 1] = result;
  };

  const checkHeader = () => {
    headers.forEach((header, index) => {
      if (normalizeHeader(found[index]!) !== header)
        throw new XlsxError('header_mismatch', rowNumber, index + 1);
    });
  };

  await parseXml(
    chunks,
    {
      open(name, attrs) {
        const depth = stack.length;
        stack.push(name);
        if (depth === 0) {
          if (name !== 'worksheet') invalid();
        } else if (cell) {
          if (name === 'f') throw new XlsxError('formula', rowNumber, cell.column);
          if (depth === 4 && name === 'v') {
            if (cell.type === 'inlineStr' || cell.value !== null) invalid(rowNumber, cell.column);
            cell.value = '';
          } else if (depth === 4 && name === 'is') {
            if (cell.type !== 'inlineStr' || cell.inline) invalid(rowNumber, cell.column);
            cell.inline = stringCollector(limits.maxCellChars, rowNumber, cell.column);
          } else if (stack[4] === 'is') cell.inline?.open(name);
        } else if (depth === 2 && name === 'row' && stack[1] === 'sheetData') {
          rowNumber = rowNumberOf(attrs.r, rowNumber);
          if (++rowElements > limits.maxRowElements)
            throw new XlsxError('too_many_rows', rowNumber);
          rowCount++;
          if (rowCount === 1 && rowNumber !== 1) throw new XlsxError('header_mismatch', rowNumber);
          inRow = true;
          column = 0;
          cells = null;
        } else if (depth === 3 && name === 'c' && inRow) {
          column = columnOf(attrs.r, rowNumber, column);
          if (++cellElements > limits.maxCellElements) invalid(rowNumber, column);
          const type = attrs.t ?? 'n';
          if (!CELL_TYPES.has(type)) invalid(rowNumber, column);
          cell = { column, type, style: Number(attrs.s ?? 0), value: null, inline: null };
        }
      },
      text(text) {
        if (!cell) return;
        if (stack[4] === 'is') cell.inline?.text(text);
        else if (stack.length === 5 && stack[4] === 'v' && cell.value !== null)
          cell.value = appendBounded(
            cell.value,
            text,
            limits.maxCellChars,
            0,
            rowNumber,
            cell.column,
          );
      },
      close(name) {
        stack.pop();
        const depth = stack.length;
        if (cell) {
          if (depth === 3) {
            keep(cell.column, cellValue(cell, rowNumber, context));
            cell = null;
          } else if (stack[4] === 'is') cell.inline?.close(name);
        } else if (depth === 2 && inRow) {
          inRow = false;
          if (rowCount === 1) checkHeader();
        }
      },
    },
    {
      maxTotalBytes: limits.maxPartBytes,
      maxElements: limits.maxElements,
      ...(context.deadline === undefined ? {} : { deadline: context.deadline }),
    },
  );
  if (rowCount === 0) throw new XlsxError('header_mismatch');
  return rows;
}
