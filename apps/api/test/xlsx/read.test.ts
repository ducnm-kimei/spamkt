import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { XLSX_LIMITS, XlsxError, type XlsxLimits } from '../../src/platform/xlsx/errors.js';
import {
  isDateFormat,
  numberText,
  readDateStyles,
  serialToIsoDate,
} from '../../src/platform/xlsx/formats.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { decodeXstring } from '../../src/platform/xlsx/strings.js';
import { buildZip, xlsxParts, type XlsxPartsOptions } from './fixtures.js';

const HEADERS = ['Họ tên', 'SĐT', 'Ngày sinh'];
const CANARIES = ['Nguyễn Mồi', '0912345678', '1990-02-28'];
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';

const inline = (text: string, ref?: string) =>
  `<c${ref ? ` r="${ref}"` : ''} t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
const row = (cells: string, r?: number | string) =>
  `<row${r === undefined ? '' : ` r="${r}"`}>${cells}</row>`;
const headerRow = row(HEADERS.map((name) => inline(name)).join(''), 1);
const canaryRowAt = (r: number) => row(CANARIES.map((value) => inline(value)).join(''), r);
const canaryRow = canaryRowAt(2);
const worksheet = (rows: string, tail = '') =>
  `<worksheet ${NS}><sheetData>${rows}</sheetData>${tail}</worksheet>`;
const sst = (items: string) => `<sst ${NS}>${items}</sst>`;
const styles = (xfs: readonly number[], numFmts = '', other = '') =>
  `<styleSheet ${NS}><numFmts>${numFmts}</numFmts>${other}<cellXfs>${xfs
    .map((id) => `<xf numFmtId="${id}"/>`)
    .join('')}</cellXfs></styleSheet>`;

const read = (parts: XlsxPartsOptions, limits?: Partial<XlsxLimits>) =>
  readXlsx(buildZip(xlsxParts(parts)), { headers: HEADERS, ...(limits ? { limits } : {}) });
const readRows = (data: string, parts: XlsxPartsOptions = {}, limits?: Partial<XlsxLimits>) =>
  read({ sheetXml: worksheet(headerRow + data), ...parts }, limits);
/** Cells of the single data row made of `cells`. */
async function cellsOf(cells: string, parts: XlsxPartsOptions = {}) {
  const { rows } = await readRows(row(cells, 2), parts);
  expect(rows).toHaveLength(1);
  return rows[0]!.cells;
}

/** Rejects with the reason and never carries workbook content. */
async function rejected(promise: Promise<unknown>, reason: string): Promise<XlsxError> {
  const error = await promise.then(
    () => expect.fail(`expected ${reason}`),
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(XlsxError);
  const xlsx = error as XlsxError;
  expect(xlsx.reason).toBe(reason);
  expect(xlsx.cause).toBeUndefined();
  const dump = [inspect(xlsx, { depth: 10 }), xlsx.stack, JSON.stringify(xlsx)].join('\n');
  for (const canary of CANARIES) expect(dump).not.toContain(canary);
  return xlsx;
}

const empty = { text: '', kind: 'empty' };
const text = (value: string) => ({ text: value, kind: 'text' });

describe('xlsx text values', () => {
  it('joins shared, inline and rich text runs without phonetic hints', async () => {
    const rich =
      '<r><rPr><b/></rPr><t xml:space="preserve">Nguyễn </t></r><r><t>Mồi</t></r><rPh sb="0" eb="1"><t>PHONETIC</t></rPh><phoneticPr fontId="1"/>';
    await expect(
      cellsOf(`<c t="s"><v>0</v></c><c t="s"><v>1</v></c><c t="inlineStr"><is>${rich}</is></c>`, {
        sharedStringsXml: sst(`<si><t>0912345678</t></si><si>${rich}</si>`),
      }),
    ).resolves.toEqual([text('0912345678'), text('Nguyễn Mồi'), text('Nguyễn Mồi')]);
  });

  it.each([
    ['=HYPERLINK("http://x","a")', '=HYPERLINK("http://x","a")'],
    ['+1', '+1'],
    ['-2', '-2'],
    ['@a', '@a'],
    ['\t=1', '\t=1'],
    ['_x000D_=1', '\r=1'],
    ['_x005F_x000D_', '_x000D_'],
    ['  a  ', '  a  '],
  ])('returns %j verbatim as text from every string source', async (raw, expected) => {
    const cells = `<c t="s"><v>0</v></c>${inline(raw)}<c t="str"><v>${raw}</v></c>`;
    await expect(
      cellsOf(cells, { sharedStringsXml: sst(`<si><t>${raw}</t></si>`) }),
    ).resolves.toEqual([text(expected), text(expected), text(expected)]);
  });

  it('decodes escapes in one pass and per text run', () => {
    expect(decodeXstring('_x0041__x0062_ _x00G0_')).toBe('Ab _x00G0_');
    expect(decodeXstring('_x005F_x005F_')).toBe('_x005F_');
  });

  it('reads booleans, d cells and empty values', async () => {
    await expect(
      cellsOf('<c t="b"><v>1</v></c><c t="b"><v>0</v></c><c t="d"><v>2025-01-01</v></c>'),
    ).resolves.toEqual([
      { text: 'TRUE', kind: 'boolean' },
      { text: 'FALSE', kind: 'boolean' },
      text('2025-01-01'),
    ]);
    await expect(cellsOf(`${inline('a')}<c t="s"/><c><v></v></c>`)).resolves.toEqual([
      text('a'),
      empty,
      empty,
    ]);
  });

  it('ignores values outside sheetData', async () => {
    const tail = `<extLst><ext>${row(inline('ghost'), 9)}<v>1</v><f>1</f></ext></extLst>`;
    const sheetXml = worksheet(headerRow + canaryRow, tail);
    await expect(read({ sheetXml })).resolves.toMatchObject({ rows: [{ rowNumber: 2 }] });
  });
});

describe('xlsx numbers and dates', () => {
  it.each([
    ['912345678', '912345678'],
    ['8.4912345678E10', '84912345678'],
    ['12345678901234567890', '12345678901234567890'],
    ['-1.50', '-1.5'],
    ['.5', '0.5'],
  ])('turns number %s into %s', async (raw, expected) => {
    const [cell] = await cellsOf(`<c><v>${raw}</v></c>`);
    expect(cell).toEqual({ text: expected, kind: 'number' });
  });

  it.each(['', ' 1', '0x10', 'Infinity', '1,5', '1e999', '--1'])('rejects number %j', (raw) => {
    expect(() => numberText(raw)).toThrow(XlsxError);
  });

  it.each([
    ['dd/mm/yyyy', true],
    ['D-MMM', true],
    ['[$-vi-VN]mmmm yyyy', true],
    ['h:mm', false],
    ['mm:ss', false],
    ['[Red]#,##0', false],
    ['0 "ngày"', false],
    ['0\\d_y*d', false],
    ['General', false],
    ['[d'.repeat(100_000), false],
  ])('detects date format %#', (code, expected) => {
    expect(isDateFormat(code)).toBe(expected);
  });

  it.each([
    [32932, false, '1990-02-28'],
    [31470, true, '1990-02-28'],
    [61, false, '1900-03-01'],
    [60.9, false, null],
    [2958465, false, '9999-12-31'],
    [2958465.5, false, null],
    [32932.25, false, null],
    [2958466, false, null],
    [0, true, '1904-01-01'],
    [-1, true, null],
    [2957003, true, '9999-12-31'],
    [2957004, true, null],
  ])('converts serial %s (1904: %s)', (serial, date1904, expected) => {
    expect(serialToIsoDate(serial, date1904)).toBe(expected);
  });

  it('applies built-in and custom date styles from cellXfs', async () => {
    const stylesXml = styles(
      [0, 14, 164],
      '<numFmt numFmtId="164" formatCode="dd/mm/yyyy"/>',
      '<dxfs><dxf><numFmt numFmtId="14" formatCode="0"/></dxf></dxfs>',
    );
    const cells = '<c s="1"><v>32932</v></c><c s="2" t="n"><v>45658</v></c><c s="1"><v>60</v></c>';
    await expect(cellsOf(cells, { stylesXml })).resolves.toEqual([
      { text: '1990-02-28', kind: 'date' },
      { text: '2025-01-01', kind: 'date' },
      { text: '60', kind: 'number' },
    ]);
  });

  it('uses the 1904 date system of the workbook', async () => {
    const workbookXml = `<workbook ${NS} xmlns:r="urn:r"><workbookPr date1904="1"/><sheets><sheet name="a" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const [cell] = await cellsOf('<c s="0"><v>31470</v></c>', {
      workbookXml,
      stylesXml: styles([14]),
    });
    expect(cell).toEqual({ text: '1990-02-28', kind: 'date' });
  });

  it('keeps time, colour, literal and redefined formats and cellStyleXfs as numbers', async () => {
    const numFmts = [
      [164, 'h:mm'],
      [165, '[Red]#,##0'],
      [166, '0 &quot;ngày&quot;'],
      [14, '0.00'],
    ]
      .map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${code}"/>`)
      .join('');
    const other = '<cellStyleXfs><xf numFmtId="22"/><xf numFmtId="22"/></cellStyleXfs>';
    for (const [index] of [164, 165, 166, 14].entries()) {
      const [cell] = await cellsOf(`<c s="${index}"><v>32932</v></c>`, {
        stylesXml: styles([164, 165, 166, 14], numFmts, other),
      });
      expect(cell).toEqual({ text: '32932', kind: 'number' });
    }
  });

  it('keeps a date-styled serial with a time part as a number', async () => {
    const stylesXml = styles([0, 14]);
    await expect(
      cellsOf('<c s="1"><v>45000.5</v></c><c s="1"><v>45000</v></c>', { stylesXml }),
    ).resolves.toEqual([
      { text: '45000.5', kind: 'number' },
      { text: '2023-03-15', kind: 'date' },
      empty,
    ]);
  });

  it('bounds the number of cell formats', async () => {
    const stylesXml = styles(new Array<number>(65_537).fill(0));
    await rejected(readRows(canaryRow, { stylesXml }), 'invalid_workbook');
  });
});

describe('xlsx positions and headers', () => {
  it('fills missing references and leaves skipped cells empty', async () => {
    const data = row(inline('a') + inline('b')) + row(inline('c', 'A3') + inline('d', 'C3'));
    await expect(readRows(data)).resolves.toEqual({
      rows: [
        { rowNumber: 2, cells: [text('a'), text('b'), empty] },
        { rowNumber: 3, cells: [text('c'), empty, text('d')] },
      ],
    });
  });

  it('keeps sparse row numbers and skips rows holding only styles', async () => {
    const styled = Array.from({ length: 100 }, (_, i) => row('<c s="0"/><c s="0"/>', i + 2));
    const data = styled.join('') + row(inline('far', 'B1000000'), 1_000_000);
    await expect(readRows(data, {}, { maxRows: 1 })).resolves.toEqual({
      rows: [{ rowNumber: 1_000_000, cells: [empty, text('far'), empty] }],
    });
  });

  const bait = (ref?: string) => inline(CANARIES[0]!, ref);
  it.each([
    ['row going back', canaryRow + row(bait(), 1)],
    ['row repeated', canaryRow + row(bait(), 2)],
    ['row zero', row(bait(), 0)],
    ['row not integer', row(bait(), '2.5')],
    ['row too large', row(bait(), 1_048_577)],
    ['implicit row too large', row(bait(), 1_048_576) + row(bait())],
    ['cell on another row', canaryRow + row(bait('A4'), 3)],
    ['cell repeated', canaryRow + row(bait('B3') + bait('B3'), 3)],
    ['cell going back', canaryRow + row(bait('B3') + bait('A3'), 3)],
    ['column XFE', canaryRow + row(bait('XFE3'), 3)],
    ['bad reference', canaryRow + row(bait('a3'), 3)],
    ['string index out of range', canaryRow + row('<c t="s"><v>3</v></c>', 3)],
    ['string index not integer', canaryRow + row('<c t="s"><v>-1</v></c>', 3)],
    ['unknown type', canaryRow + row('<c t="z"><v>1</v></c>', 3)],
    ['bad boolean', canaryRow + row('<c t="b"><v>2</v></c>', 3)],
    ['bad number', canaryRow + row('<c><v>0912345678x</v></c>', 3)],
    ['two values', canaryRow + row('<c><v>1</v><v>2</v></c>', 3)],
  ])('rejects %s', async (_, data) => {
    const sharedStringsXml = sst(CANARIES.map((v) => `<si><t>${v}</t></si>`).join(''));
    await rejected(readRows(data, { sharedStringsXml }), 'invalid_workbook');
  });

  it.each<[string, XlsxPartsOptions]>([
    ['sheet', { sheetXml: `<chartsheet ${NS}>${canaryRow}</chartsheet>` }],
    ['shared strings', { sharedStringsXml: `<types><si><t>Nguyễn Mồi</t></si></types>` }],
    ['styles', { stylesXml: `<foo><cellXfs><xf numFmtId="14"/></cellXfs></foo>` }],
  ])('rejects a wrong %s root', async (_, parts) => {
    await rejected(read(parts), 'invalid_workbook');
  });

  it('matches headers after NFC and trimming, and allows a header-only sheet', async () => {
    const cells = HEADERS.map((name) => inline(`  ${name.normalize('NFD')} `)).join('');
    const sheetXml = worksheet(row(`${cells}<c s="0"/>`, 1));
    await expect(read({ sheetXml })).resolves.toEqual({ rows: [] });
  });

  const header = (names: string[], r = 1) => row(names.map((name) => inline(name)).join(''), r);
  it.each([
    ['wrong name', header(['Họ tên', 'Phone', 'Ngày sinh'])],
    ['missing column', header(['Họ tên', 'SĐT'])],
    ['extra column', header([...HEADERS, 'Nguyễn Mồi'])],
    ['first row at 2', header(HEADERS, 2)],
    ['empty header row', row('', 1) + canaryRow],
    ['empty sheet', ''],
  ])('reports header_mismatch for %s', async (_, data) => {
    const later = row(CANARIES.map((v) => inline(v)).join(''), 9);
    await rejected(read({ sheetXml: worksheet(data && data + later) }), 'header_mismatch');
  });

  it('rejects data beyond the template but ignores empty extra cells', async () => {
    const extra = (cell: string) => row(CANARIES.map((v) => inline(v)).join('') + cell, 2);
    await expect(readRows(extra(`<c s="0"/>${inline('')}`))).resolves.toMatchObject({
      rows: [{ rowNumber: 2 }],
    });
    const error = await rejected(readRows(extra(inline('x'))), 'too_many_columns');
    expect([error.row, error.column]).toEqual([2, 4]);
  });
});

describe('xlsx refusals and limits', () => {
  it.each([
    ['plain', canaryRow + row('<c><f>1+1</f><v>2</v></c>', 3), 3, 1],
    ['empty shared', canaryRow + row('<c r="B3"><f t="shared" si="0"/></c>', 3), 3, 2],
    ['outside the template', canaryRow + row('<c r="Z3"><f/></c>', 3), 3, 26],
    ['error result', canaryRow + row('<c t="e"><f>1/0</f><v>#DIV/0!</v></c>', 3), 3, 1],
  ])('rejects a %s formula with its position', async (_, data, atRow, atColumn) => {
    const error = await rejected(readRows(data), 'formula');
    expect([error.row, error.column]).toEqual([atRow, atColumn]);
  });

  it('rejects a formula in the header row', async () => {
    const sheetXml = worksheet(row(`${inline('Họ tên')}<c><f>A1</f></c>`, 1) + canaryRow);
    const error = await rejected(read({ sheetXml }), 'formula');
    expect([error.row, error.column]).toEqual([1, 2]);
  });

  it('rejects error cells', async () => {
    const data = canaryRow + row('<c t="e"><v>#N/A</v></c>', 3);
    const error = await rejected(readRows(data), 'error_cell');
    expect([error.row, error.column]).toEqual([3, 1]);
  });

  const dataRows = (count: number) =>
    Array.from({ length: count }, (_, i) => row(inline(CANARIES[0]!), i + 2)).join('');

  it('reads 5000 rows and refuses the 5001st', async () => {
    const full = await readRows(dataRows(5_000));
    expect(full.rows).toHaveLength(5_000);
    const error = await rejected(readRows(dataRows(5_001)), 'too_many_rows');
    expect(error.row).toBe(5_002);
  });

  it('stops at the row limit before reaching broken XML', async () => {
    const sheetXml = `<worksheet ${NS}><sheetData>${headerRow}${dataRows(5_001)}<<broken`;
    await rejected(read({ sheetXml }), 'too_many_rows');
  });

  const long = (length: number) => CANARIES[1]!.repeat(length).slice(0, length);
  const sources: [string, (value: string) => [string, XlsxPartsOptions]][] = [
    ['shared', (v) => ['<c t="s"><v>0</v></c>', { sharedStringsXml: sst(`<si><t>${v}</t></si>`) }]],
    ['inline', (v) => [inline(v), {}]],
    ['str', (v) => [`<c t="str"><v>${v}</v></c>`, {}]],
  ];

  it.each(sources)('caps %s cell text at 32767 characters', async (_, source) => {
    const [cell] = await cellsOf(...source(long(32_767)));
    expect(cell!.text).toHaveLength(32_767);
    const [cells, parts] = source(long(32_768));
    await rejected(readRows(row(cells, 2), parts), 'cell_too_long');
  });

  it('counts decoded characters, not escape characters', async () => {
    const [cell] = await cellsOf(inline('_x0061_'.repeat(32_767)));
    expect(cell!.text).toBe('a'.repeat(32_767));
  });

  it.each([
    ['runs of a shared string', `<sst ${NS}><si><t>abc</t><r><t>def</t></r><<broken`, undefined],
    ['inline runs', undefined, '<c t="inlineStr"><is><t>abc</t><t>def</t><<broken'],
    ['a value', undefined, `<c t="str"><v>${'a'.repeat(36)}</v><<broken`],
  ])('stops gathering %s as soon as the limit is passed', async (_, sharedStringsXml, cell) => {
    const sheetXml = `<worksheet ${NS}><sheetData><row r="1">${cell ?? ''}`;
    const parts = sharedStringsXml ? { sharedStringsXml } : { sheetXml };
    await rejected(read(parts, { maxCellChars: 5 }), 'cell_too_long');
  });

  it('caps a number that stays long after conversion', async () => {
    const data = row('<c><v>091234567800</v></c>', 2);
    const sheetXml = worksheet(row(inline('Họ tên') + inline('SĐT'), 1) + data);
    await rejected(
      readXlsx(buildZip(xlsxParts({ sheetXml })), {
        headers: ['Họ tên', 'SĐT'],
        limits: { maxCellChars: 11 },
      }),
      'cell_too_long',
    );
  });

  it('caps the shared string count while reading', async () => {
    const items = '<si><t>Nguyễn Mồi</t></si>'.repeat(3);
    await expect(
      readRows(canaryRow, { sharedStringsXml: sst(items) }, { maxSharedStrings: 3 }),
    ).resolves.toBeDefined();
    await rejected(
      read({ sharedStringsXml: `<sst ${NS}>${items}<<broken` }, { maxSharedStrings: 2 }),
      'too_many_strings',
    );
  });

  it('stops shared strings that lie about their size and pass the unzip ceiling', async () => {
    const entries = xlsxParts({
      sheetXml: worksheet(headerRow + canaryRow),
      sharedStringsXml: sst('<si><t>Nguyễn Mồi</t></si>'.repeat(5_000)),
    });
    entries.find((entry) => entry.name === 'xl/sharedStrings.xml')!.declaredSize = 10;
    await rejected(
      readXlsx(buildZip(entries), { headers: HEADERS, limits: { maxUnzippedBytes: 20_000 } }),
      'unzipped_too_large',
    );
  });

  it.each(['xl/sharedStrings.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml'])(
    'returns nothing when %s has a false declared size',
    async (name) => {
      const entries = xlsxParts({ sheetXml: worksheet(headerRow + canaryRow) });
      const entry = entries.find((candidate) => candidate.name === name)!;
      entry.declaredSize = Buffer.byteLength(entry.data as string) + 1;
      await rejected(readXlsx(buildZip(entries), { headers: HEADERS }), 'corrupt_zip');
    },
  );
});

describe('xlsx hardening against hostile workbooks', () => {
  it('reads a workbook declared only by a Default content type', async () => {
    const entries = xlsxParts({ sheetXml: worksheet(headerRow + canaryRow) });
    entries[0]!.data = String(entries[0]!.data)
      .replace(
        '<Default Extension="xml" ContentType="application/xml"/>',
        '<Default Extension="XML" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
      )
      .replace(/<Override PartName="\/xl\/workbook\.xml"[^>]*\/>/u, '');
    await expect(readXlsx(buildZip(entries), { headers: HEADERS })).resolves.toEqual({
      rows: [{ rowNumber: 2, cells: CANARIES.map(text) }],
    });
  });

  it('rejects a NUL character with its position', async () => {
    const data = canaryRow + row(inline('a', 'A3') + inline('_x0000_', 'B3'), 3);
    const error = await rejected(readRows(data), 'invalid_character');
    expect([error.row, error.column]).toEqual([3, 2]);
  });

  it.each([
    ['NUL in str', '<c t="str"><v>a_x0000_</v></c>'],
    ['lone surrogate inline', inline('_xD800_')],
  ])('rejects %s', async (_, cell) => {
    const error = await rejected(readRows(canaryRow + row(cell, 3)), 'invalid_character');
    expect([error.row, error.column]).toEqual([3, 1]);
  });

  it('rejects a lone surrogate in a shared string', async () => {
    const sharedStringsXml = sst(`<si><t>${CANARIES[0]}</t></si><si><t>a_xD800_</t></si>`);
    await rejected(readRows(canaryRow, { sharedStringsXml }), 'invalid_character');
  });

  it.each([
    ['a value in an inline cell', '<c r="A2" t="inlineStr"><v>1</v></c>', 1],
    ['nested inline runs', '<c r="B2" t="inlineStr"><is><t>a<t>b</t></t></is></c>', 2],
    ['inline text in a number cell', '<c r="A2"><is><t>x</t></is></c>', 1],
    ['inline text in a shared cell', '<c r="C2" t="s"><is><t>x</t></is></c>', 3],
  ])('rejects %s with its position', async (_, cell, atColumn) => {
    const error = await rejected(readRows(row(cell, 2) + canaryRowAt(3)), 'invalid_workbook');
    expect([error.row, error.column]).toEqual([2, atColumn]);
  });

  it.each([
    ['bad number', '<c r="C4"><v>1e</v></c>', 3],
    ['shared index out of range', '<c r="B4" t="s"><v>7</v></c>', 2],
    ['bad boolean', '<c r="D4" t="b"><v>2</v></c>', 4],
  ])('reports the position of a %s', async (_, cell, atColumn) => {
    const error = await rejected(readRows(canaryRow + row(cell, 4)), 'invalid_workbook');
    expect([error.row, error.column]).toEqual([4, atColumn]);
  });

  it('bounds row elements, even empty ones', async () => {
    await expect(readRows('<row/>'.repeat(19_999))).resolves.toEqual({ rows: [] });
    await rejected(readRows(canaryRow + '<row/>'.repeat(20_001)), 'too_many_rows');
  });

  it('bounds cell elements, even empty ones', async () => {
    // The header row holds three cells.
    await expect(readRows(row('<c/>'.repeat(7), 2), {}, { maxCellElements: 10 })).resolves.toEqual({
      rows: [],
    });
    const error = await rejected(
      readRows(
        row('<c/>'.repeat(11), 2) + canaryRowAt(3),
        {},
        {
          maxCellElements: 10,
        },
      ),
      'invalid_workbook',
    );
    expect([error.row, error.column]).toEqual([2, 8]);
  });

  it('bounds the bytes of the sheet and shared strings parts', async () => {
    const padding = row(inline('x'.repeat(2_000)), 3);
    await rejected(readRows(canaryRow + padding, {}, { maxPartBytes: 1_024 }), 'invalid_xml');
    const sharedStringsXml = sst(`<si><t>${CANARIES[0]}</t></si>`.repeat(100));
    await rejected(
      readRows(canaryRow, { sharedStringsXml }, { maxPartBytes: 1_024 }),
      'invalid_xml',
    );
    await expect(readRows(canaryRow + padding, { sharedStringsXml })).resolves.toBeDefined();
  });

  it('bounds the bytes of the styles part like the other parts', async () => {
    const stylesXml = styles(new Array<number>(200).fill(0));
    await rejected(readRows(canaryRow, { stylesXml }, { maxPartBytes: 2_048 }), 'invalid_xml');
    await expect(readRows(canaryRow, {}, { maxPartBytes: 2_048 })).resolves.toBeDefined();
  });

  it('applies the parse deadline to the styles part', async () => {
    async function* chunks() {
      yield new TextEncoder().encode(`<foo ${NS}/>`);
    }
    // Without a deadline the wrong root would be invalid_workbook.
    await expect(readDateStyles(chunks(), XLSX_LIMITS, performance.now())).rejects.toMatchObject({
      reason: 'too_slow',
    });
    await expect(readDateStyles(chunks(), XLSX_LIMITS)).rejects.toMatchObject({
      reason: 'invalid_workbook',
    });
  });

  it.each<[string, (junk: string) => XlsxPartsOptions]>([
    ['sheet', (junk) => ({ sheetXml: worksheet(headerRow + canaryRow, junk) })],
    ['shared strings', (junk) => ({ sheetXml: worksheet(headerRow), sharedStringsXml: sst(junk) })],
    ['styles', (junk) => ({ sheetXml: worksheet(headerRow), stylesXml: styles([0], '', junk) })],
  ])('bounds the element count of the %s part', async (_, parts) => {
    const junk = '<extLst/>'.repeat(300);
    await rejected(read(parts(junk), { maxElements: 200 }), 'invalid_xml');
    await expect(read(parts(junk))).resolves.toBeDefined();
  });

  it('stops parsing after the deadline', async () => {
    const data = Array.from({ length: 200 }, (_, i) => row(inline(CANARIES[0]!), i + 2)).join('');
    await rejected(readRows(data, {}, { maxParseMs: 0 }), 'too_slow');
  });
});
