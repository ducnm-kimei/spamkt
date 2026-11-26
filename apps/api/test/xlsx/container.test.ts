import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { XlsxError } from '../../src/platform/xlsx/errors.js';
import { openXlsxPackage } from '../../src/platform/xlsx/package.js';
import { openXlsxZip } from '../../src/platform/xlsx/zip.js';
import { parseXml } from '../../src/platform/xlsx/xml.js';
import { buildZip, xlsxParts, type ZipFixtureEntry } from './fixtures.js';

async function reason(promise: Promise<unknown>, expected: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ reason: expected });
}

async function readAll(zip: Awaited<ReturnType<typeof openXlsxZip>>, name: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of zip.read(name)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function* xmlChunks(value: Uint8Array, split = value.byteLength): AsyncGenerator<Uint8Array> {
  yield value.subarray(0, split);
  yield value.subarray(split);
}

const packageBytes = (entries: readonly ZipFixtureEntry[] = xlsxParts()) => buildZip(entries);

describe('bounded XLSX ZIP container', () => {
  it('opens a minimal package, prefixed XML names, absolute target and date1904', async () => {
    const entries = xlsxParts({
      workbookXml:
        `<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:workbookPr date1904="true"/><x:sheets><x:sheet name="One" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`,
    });
    entries[1]!.data = `<x:Relationships xmlns:x="http://schemas.openxmlformats.org/package/2006/relationships"><x:Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/xl/workbook.xml"/></x:Relationships>`;
    entries[3]!.data = `<x:Relationships xmlns:x="http://schemas.openxmlformats.org/package/2006/relationships"><x:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/><x:Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><x:Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></x:Relationships>`;
    entries.push({ name: 'xl/printerSettings/printerSettings1.bin', data: 'allowed binary' });
    const opened = await openXlsxPackage(packageBytes(entries));
    expect(opened).toMatchObject({
      sheetPath: 'xl/worksheets/sheet1.xml',
      sharedStringsPath: 'xl/sharedStrings.xml',
      stylesPath: 'xl/styles.xml',
      date1904: true,
    });
  });

  it.each([
    ['empty', Buffer.alloc(0)],
    ['CSV', Buffer.from('a,b\n1,2')],
    ['PDF', Buffer.from('%PDF-1.7')],
  ] as const)('rejects %s as not an XLSX file', async (_label, input) => {
    await reason(openXlsxZip(input), 'not_xlsx');
  });

  it('checks the input limit before parsing the ZIP signature', async () => {
    const exactlyFiveMiB = Buffer.alloc(5 * 1024 * 1024);
    exactlyFiveMiB.set([0x50, 0x4b, 0x03, 0x04]);
    await reason(openXlsxZip(exactlyFiveMiB), 'corrupt_zip');
    const tooLarge = Buffer.concat([exactlyFiveMiB, Buffer.of(0)]);
    await reason(openXlsxZip(tooLarge), 'file_too_large');
  });

  it.each([
    ['OLE', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
    ['traditional encryption', buildZip([{ name: 'a', data: 'x', flags: 1 }])],
    ['strong encryption', buildZip([{ name: 'a', data: 'x', flags: 0x40 }])],
  ] as const)('rejects %s as encrypted or legacy', async (_label, input) => {
    await reason(openXlsxZip(input), 'encrypted_or_legacy');
  });

  it('enforces declared and actual uncompressed limits, including ZIP64', async () => {
    const fiftyOneMiB = Buffer.alloc(51 * 1024 * 1024);
    await reason(openXlsxZip(buildZip([{ name: 'huge', data: fiftyOneMiB }])), 'unzipped_too_large');

    const claimedSmall = await openXlsxZip(
      buildZip([{ name: 'lying', data: fiftyOneMiB, declaredSize: 10 }]),
    );
    await reason(readAll(claimedSmall, 'lying'), 'unzipped_too_large');

    const overByTotals = buildZip([
      { name: 'one', data: '1234' },
      { name: 'two', data: '5678' },
    ]);
    await reason(
      openXlsxZip(overByTotals, {
        maxInputBytes: 1024,
        maxUnzippedBytes: 7,
        maxEntries: 5,
        maxRows: 5,
        maxSharedStrings: 5,
        maxCellChars: 10,
      }),
      'unzipped_too_large',
    );
    await reason(
      openXlsxZip(buildZip([{ name: 'zip64', data: '', zip64: 1_000_000_000_000n }])),
      'unzipped_too_large',
    );
  });

  it('accepts the exact limit and rejects bytes that do not match the declaration', async () => {
    const limits = {
      maxInputBytes: 1024,
      maxUnzippedBytes: 4,
      maxEntries: 5,
      maxRows: 5,
      maxSharedStrings: 5,
      maxCellChars: 10,
    } as const;
    const zip = await openXlsxZip(buildZip([{ name: 'four', data: '1234' }]), limits);
    expect((await readAll(zip, 'four')).toString()).toBe('1234');
    const mismatched = await openXlsxZip(buildZip([{ name: 'bad', data: '123', declaredSize: 2 }]), limits);
    await reason(readAll(mismatched, 'bad'), 'corrupt_zip');
  });

  it('rejects duplicate names, unsafe paths, overlapping records and unsupported methods', async () => {
    const invalidEntries: ZipFixtureEntry[][] = [
      [{ name: 'a', data: 'x' }, { name: 'A', data: 'y' }],
      [{ name: '../a', data: 'x' }],
      [{ name: 'a\\b', data: 'x' }],
      [{ name: 'a', data: 'x', method: 12 as ZipFixtureEntry['method'] }],
      [{ name: 'a', data: 'x' }, { name: 'b', data: 'y', offset: 0 }],
    ];
    for (const entries of invalidEntries)
      await reason(openXlsxZip(buildZip(entries)), 'corrupt_zip');
  });

  it('rejects an entry count above the configured maximum', async () => {
    const zip = buildZip([{ name: 'a', data: '' }, { name: 'b', data: '' }]);
    await reason(
      openXlsxZip(zip, {
        maxInputBytes: 1024,
        maxUnzippedBytes: 1024,
        maxEntries: 1,
        maxRows: 5,
        maxSharedStrings: 5,
        maxCellChars: 10,
      }),
      'too_many_entries',
    );
  });
});

describe('XLSX OOXML package validation', () => {
  it.each([
    [
      'macro content type',
      (entries: ZipFixtureEntry[]) => {
        entries[0]!.data = String(entries[0]!.data).replace(
          'spreadsheetml.sheet.main+xml',
          'spreadsheetml.sheet.macroEnabled.main+xml',
        );
      },
    ],
    ['VBA project', (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/vbaProject.bin', data: 'x' })],
    ['VBA data', (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/vbaData.xml', data: 'x' })],
    ['macro sheet', (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/macrosheets/sheet1.xml', data: 'x' })],
    ['dialog sheet', (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/dialogsheets/sheet1.xml', data: 'x' })],
    ['ActiveX', (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/activeX/control.xml', data: 'x' })],
  ] as const)('rejects %s', async (_label, mutate) => {
    const entries = xlsxParts();
    mutate(entries);
    await reason(openXlsxPackage(packageBytes(entries)), 'macro_enabled');
  });

  it.each([
    ['DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
    ['XLTX', 'application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml'],
  ] as const)('rejects %s workbook content type', async (_label, contentType) => {
    const entries = xlsxParts();
    entries[0]!.data = String(entries[0]!.data).replace('spreadsheetml.sheet.main+xml', contentType);
    await reason(openXlsxPackage(packageBytes(entries)), 'not_xlsx');
  });

  it('rejects missing package content types', async () => {
    await reason(openXlsxPackage(packageBytes(xlsxParts().slice(1))), 'not_xlsx');
  });

  it('allows optional shared strings and styles relationships to be absent', async () => {
    const entries = xlsxParts();
    entries[3]!.data = `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
    const opened = await openXlsxPackage(packageBytes(entries));
    expect(opened).toMatchObject({ sharedStringsPath: null, stylesPath: null });
  });

  it('rejects workbook sheet counts including hidden sheets', async () => {
    const entries = xlsxParts({
      workbookXml: `<workbook xmlns:r="urn:r"><sheets><sheet name="A" r:id="rId1"/><sheet name="B" state="hidden" r:id="rId2"/></sheets></workbook>`,
    });
    await reason(openXlsxPackage(packageBytes(entries)), 'multiple_sheets');
    entries[2]!.data = `<workbook><sheets/></workbook>`;
    await reason(openXlsxPackage(packageBytes(entries)), 'invalid_workbook');
  });

  it.each([
    ['external target', 'Target="worksheets/sheet1.xml"', 'Target="https://example.invalid/sheet.xml" TargetMode="External"'],
    ['root traversal', 'Target="worksheets/sheet1.xml"', 'Target="../../outside.xml"'],
    ['missing part', 'Target="worksheets/sheet1.xml"', 'Target="worksheets/missing.xml"'],
    ['chartsheet', 'relationships/worksheet" Target="worksheets/sheet1.xml', 'relationships/chartsheet" Target="worksheets/sheet1.xml'],
  ] as const)('rejects invalid worksheet relationship: %s', async (_label, before, after) => {
    const entries = xlsxParts();
    entries[3]!.data = String(entries[3]!.data).replace(before, after);
    await reason(openXlsxPackage(packageBytes(entries)), 'invalid_workbook');
  });

  it('rejects a package whose content-types root is not Types', async () => {
    const entries = xlsxParts();
    entries[0]!.data = '<Other/>';
    await reason(openXlsxPackage(packageBytes(entries)), 'not_xlsx');
  });
});

describe('safe streaming XML parser', () => {
  it.each([
    '<!DOCTYPE x [<!ENTITY a "ha"><!ENTITY b "&a;&a;">]><x>&b;</x>',
    '<!DOCTYPE x [<!ENTITY x SYSTEM "file:///etc/passwd">]><x>&x;</x>',
    '<x>&unknown;</x>',
    '<root><child></root>',
    `${'<x>'.repeat(65)}${'</x>'.repeat(65)}`,
    `<x ${Array.from({ length: 65 }, (_, i) => `a${i}="v"`).join(' ')}/>`
  ] as const)('rejects unsafe or malformed XML', async (xml) => {
    await reason(parseXml(xmlChunks(Buffer.from(xml)), {}), 'invalid_xml');
  });

  it.each([
    Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x78, 0x00, 0x2f, 0x00, 0x3e, 0x00]),
    Buffer.from([0x3c, 0x78, 0x3e, 0xc3, 0x28, 0x3c, 0x2f, 0x78, 0x3e]),
  ] as const)('rejects malformed UTF-8/UTF-16 input', async (input) => {
    await reason(parseXml(xmlChunks(input), {}), 'invalid_xml');
  });

  it('preserves split multibyte text and CDATA content', async () => {
    const text = 'Nguyễn';
    const textBytes = Buffer.from(`<x>${text}<![CDATA[ Mồi]]></x>`);
    const split = textBytes.indexOf(Buffer.from('ễ')) + 1;
    const seen: string[] = [];
    await parseXml(xmlChunks(textBytes, split), { text: (chunk) => seen.push(chunk) });
    expect(seen.join('')).toBe('Nguyễn Mồi');
  });

  it('preserves XlsxError thrown by a parser handler or chunk source', async () => {
    const expected = new XlsxError('formula', 2, 3);
    await expect(
      parseXml(xmlChunks(Buffer.from('<x/>')), {
        open: () => {
          throw expected;
        },
      }),
    ).rejects.toBe(expected);
    async function* brokenChunks(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array();
      throw expected;
    }
    await expect(parseXml(brokenChunks(), {})).rejects.toBe(expected);
  });

  it('does not expose source text in parser errors', async () => {
    const bait = 'Nguyễn Mồi 0912345678';
    let caught: unknown;
    try {
      await parseXml(xmlChunks(Buffer.from(`<x>${bait}`)), {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ reason: 'invalid_xml' });
    expect(inspect(caught)).not.toContain(bait);
    expect((caught as Error).stack).not.toContain(bait);
    expect(JSON.stringify(caught)).not.toContain(bait);
    expect((caught as Error & { cause?: unknown }).cause).toBeUndefined();
  });
});
