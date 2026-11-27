import { PassThrough, Readable } from 'node:stream';
import yazl from 'yazl';
import { XLSX_LIMITS, XlsxError } from './errors.js';
import { encodeXstring, escapeXml } from './strings.js';

export const XLSX_WRITE_MAX_ROWS = 20_000;
export const XLSX_WRITE_MAX_COLUMNS = 32;

const CHUNK_CHARS = 64 * 1024;
const SHEET_PATH = 'xl/worksheets/sheet1.xml';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const PACKAGE_NS = 'http://schemas.openxmlformats.org/package/2006';
const OFFICE_RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const OFFICE_TYPE = 'application/vnd.openxmlformats-officedocument.';

const relationships = (...targets: [type: string, target: string][]) =>
  `${XML}<Relationships xmlns="${PACKAGE_NS}/relationships">${targets
    .map(
      ([type, target], index) =>
        `<Relationship Id="rId${index + 1}" Type="${OFFICE_RELS}/${type}" Target="${target}"/>`,
    )
    .join('')}</Relationships>`;

const override = (path: string, type: string) =>
  `<Override PartName="/${path}" ContentType="${OFFICE_TYPE}spreadsheetml.${type}+xml"/>`;

const CONTENT_TYPES =
  `${XML}<Types xmlns="${PACKAGE_NS}/content-types">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  override('xl/workbook.xml', 'sheet.main') +
  override(SHEET_PATH, 'worksheet') +
  override('xl/styles.xml', 'styles') +
  '</Types>';

// Style 1 is Text (numFmtId 49) with quotePrefix, so Excel never reads a cell as a formula,
// even after someone edits it.
const XF = 'fontId="0" fillId="0" borderId="0"';
const STYLES =
  `${XML}<styleSheet xmlns="${MAIN_NS}">` +
  '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  `<cellStyleXfs count="1"><xf numFmtId="0" ${XF}/></cellStyleXfs>` +
  `<cellXfs count="2"><xf numFmtId="0" ${XF} xfId="0"/>` +
  `<xf numFmtId="49" ${XF} xfId="0" applyNumberFormat="1" quotePrefix="1"/></cellXfs>` +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

const staticParts = (sheetName: string): [path: string, xml: string][] => [
  ['[Content_Types].xml', CONTENT_TYPES],
  ['_rels/.rels', relationships(['officeDocument', 'xl/workbook.xml'])],
  [
    'xl/workbook.xml',
    `${XML}<workbook xmlns="${MAIN_NS}" xmlns:r="${OFFICE_RELS}"><sheets>` +
      // A sheet name is a plain XML attribute: checkSheetName leaves only markup to escape.
      `<sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/>` +
      '</sheets></workbook>',
  ],
  [
    'xl/_rels/workbook.xml.rels',
    relationships(['worksheet', 'worksheets/sheet1.xml'], ['styles', 'styles.xml']),
  ],
  ['xl/styles.xml', STYLES],
];

function invalid(row?: number, column?: number): never {
  throw new XlsxError('invalid_input', row, column);
}

function checkHeaders(headers: readonly string[]): void {
  if (!Array.isArray(headers) || !headers.length || headers.length > XLSX_WRITE_MAX_COLUMNS)
    invalid();
  const seen = new Set<string>();
  for (const header of headers as readonly unknown[]) {
    if (typeof header !== 'string' || header.length > XLSX_LIMITS.maxCellChars) invalid();
    const key = header.normalize('NFC').trim();
    if (!key || seen.has(key)) invalid();
    seen.add(key);
  }
}

function checkSheetName(name: string): void {
  if (
    typeof name !== 'string' ||
    name.length < 1 ||
    name.length > 31 ||
    /[[\]:*?/\\\uFFFE\uFFFF]/u.test(name) ||
    [...name].some((char) => char.charCodeAt(0) < 0x20) ||
    !name.isWellFormed() ||
    name.startsWith("'") ||
    name.endsWith("'")
  )
    invalid();
}

function checkRow(row: readonly unknown[], width: number, rowNumber: number): void {
  if (!Array.isArray(row) || row.length !== width) invalid(rowNumber);
  // An index loop: `every` would skip the holes of a sparse array.
  for (let index = 0; index < width; index++) {
    const value: unknown = row[index];
    if (typeof value !== 'string') invalid(rowNumber, index + 1);
    if (value.length > XLSX_LIMITS.maxCellChars)
      throw new XlsxError('cell_too_long', rowNumber, index + 1);
  }
}

const columnName = (index: number): string =>
  (index < 26 ? '' : columnName(Math.floor(index / 26) - 1)) +
  String.fromCharCode(65 + (index % 26));

const rowXml = (rowNumber: number, values: readonly string[]) =>
  `<row r="${rowNumber}">${values
    .map(
      (value, index) =>
        `<c r="${columnName(index)}${rowNumber}" s="1" t="inlineStr">` +
        `<is><t xml:space="preserve">${encodeXstring(value)}</t></is></c>`,
    )
    .join('')}</row>`;

async function* sheetChunks(
  headers: readonly string[],
  rows: Iterable<readonly string[]> | AsyncIterable<readonly string[]>,
): AsyncGenerator<Buffer> {
  // The column style keeps cells typed into an empty template as Text.
  const columns = headers.map(
    (_, index) =>
      `<col min="${index + 1}" max="${index + 1}" width="24" style="1" customWidth="1"/>`,
  );
  let pending =
    `${XML}<worksheet xmlns="${MAIN_NS}"><cols>${columns.join('')}</cols><sheetData>` +
    rowXml(1, headers);
  let rowNumber = 1;
  for await (const row of rows) {
    rowNumber++;
    if (rowNumber > XLSX_WRITE_MAX_ROWS + 1) throw new XlsxError('too_many_rows', rowNumber);
    checkRow(row, headers.length, rowNumber);
    pending += rowXml(rowNumber, row);
    if (pending.length >= CHUNK_CHARS) {
      yield Buffer.from(pending);
      pending = '';
    }
  }
  yield Buffer.from(`${pending}</sheetData></worksheet>`);
}

/**
 * Streams a one-sheet workbook in which every cell is an inline string: no formulas, no typed
 * values. Rows are pulled only as fast as the output is read. Bad options throw at once; a failure
 * while streaming destroys the output with an XlsxError that carries no row content.
 */
export function writeXlsx(options: {
  sheetName: string;
  headers: readonly string[];
  rows: Iterable<readonly string[]> | AsyncIterable<readonly string[]>;
}): Readable {
  checkHeaders(options.headers);
  checkSheetName(options.sheetName);
  const zip = new yazl.ZipFile();
  const out = new PassThrough();
  const source = Readable.from(sheetChunks([...options.headers], options.rows), {
    objectMode: false,
  });
  // The original error is dropped, not chained: a row source may put customer data in it.
  const abort = (error: unknown) => {
    out.destroy(error instanceof XlsxError ? error : new XlsxError('write_failed'));
    source.destroy();
  };
  // yazl does not listen for errors of a source stream: unheard, one would crash the process.
  source.on('error', abort);
  zip.on('error', abort);
  // Closes the row source when the consumer gives up; a no-op after a complete write.
  out.once('close', () => source.destroy());

  zip.outputStream.pipe(out);
  for (const [path, xml] of staticParts(options.sheetName)) zip.addBuffer(Buffer.from(xml), path);
  zip.addReadStream(source, SHEET_PATH);
  zip.end();
  return out;
}
