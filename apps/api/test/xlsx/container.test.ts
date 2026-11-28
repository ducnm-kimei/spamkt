import { inspect } from 'node:util';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { XLSX_LIMITS, XlsxError } from '../../src/platform/xlsx/errors.js';
import { openXlsxPackage } from '../../src/platform/xlsx/package.js';
import { hasDisjointRecords } from '../../src/platform/xlsx/records.js';
import { openXlsxZip } from '../../src/platform/xlsx/zip.js';
import { parseXml } from '../../src/platform/xlsx/xml.js';
import { buildZip, xlsxParts, type ZipFixtureEntry } from './fixtures.js';

async function reason(promise: Promise<unknown>, expected: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(XlsxError);
  await expect(promise).rejects.toMatchObject({
    name: 'XlsxError',
    reason: expected,
    message: `xlsx rejected: ${expected}`,
  });
}

async function readAll(
  zip: Awaited<ReturnType<typeof openXlsxZip>>,
  name: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of zip.read(name)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function descriptor(
  data: string,
  options: {
    signed: boolean;
    width: 4 | 8;
    wrong?: 'crc' | 'compressedSize' | 'uncompressedSize';
  },
): Buffer {
  const { signed, width, wrong } = options;
  const start = signed ? 4 : 0;
  const out = Buffer.alloc(start + 4 + 2 * width);
  if (signed) out.writeUInt32LE(0x08074b50, 0);
  out.writeUInt32LE((crc32(data) ^ (wrong === 'crc' ? 1 : 0)) >>> 0, start);
  // Writing the low 32 bits leaves the high half of a zip64 size at zero.
  out.writeUInt32LE(data.length + (wrong === 'compressedSize' ? 1 : 0), start + 4);
  out.writeUInt32LE(data.length + (wrong === 'uncompressedSize' ? 1 : 0), start + 4 + width);
  return out;
}

async function* xmlChunks(value: Uint8Array, split = value.byteLength): AsyncGenerator<Uint8Array> {
  yield value.subarray(0, split);
  yield value.subarray(split);
}

const packageBytes = (entries: readonly ZipFixtureEntry[] = xlsxParts()) => buildZip(entries);

describe('bounded XLSX ZIP container', () => {
  it('opens the default package with optional part paths and the default date system', async () => {
    await expect(openXlsxPackage(packageBytes())).resolves.toMatchObject({
      sheetPath: 'xl/worksheets/sheet1.xml',
      sharedStringsPath: 'xl/sharedStrings.xml',
      stylesPath: 'xl/styles.xml',
      date1904: false,
    });
  });

  it('opens a minimal package, prefixed XML names, absolute target and date1904', async () => {
    const entries = xlsxParts({
      workbookXml: `<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:workbookPr date1904="true"/><x:sheets><x:sheet name="One" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`,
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
    await reason(
      openXlsxZip(buildZip([{ name: 'huge', data: fiftyOneMiB }])),
      'unzipped_too_large',
    );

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
        ...XLSX_LIMITS,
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
      ...XLSX_LIMITS,
      maxInputBytes: 1024,
      maxUnzippedBytes: 4,
      maxEntries: 5,
      maxRows: 5,
      maxSharedStrings: 5,
      maxCellChars: 10,
    } as const;
    const zip = await openXlsxZip(buildZip([{ name: 'four', data: '1234' }]), limits);
    expect((await readAll(zip, 'four')).toString()).toBe('1234');
    const mismatched = await openXlsxZip(
      buildZip([{ name: 'bad', data: '123', declaredSize: 2 }]),
      limits,
    );
    await reason(readAll(mismatched, 'bad'), 'corrupt_zip');
  });

  it.each([0, 8] as const)(
    'shares the actual byte budget across reads for method %i',
    async (method) => {
      const limits = { ...XLSX_LIMITS, maxUnzippedBytes: 7 };
      const zip = await openXlsxZip(
        buildZip([
          { name: 'a', data: '1234', method },
          { name: 'b', data: '567', method },
        ]),
        limits,
      );
      expect(zip.has('A')).toBe(true);
      expect(zip.names).toEqual(['a', 'b']);
      expect((await readAll(zip, 'A')).toString()).toBe('1234');
      expect((await readAll(zip, 'B')).toString()).toBe('567');
      await reason(readAll(zip, 'a'), 'unzipped_too_large');
    },
  );

  it('rejects an over-budget chunk before yielding it', async () => {
    const zip = await openXlsxZip(
      buildZip([{ name: 'a', data: Buffer.alloc(100_000), declaredSize: 0 }]),
      { ...XLSX_LIMITS, maxUnzippedBytes: 17 },
    );
    const stream = zip.read('a');
    await reason(stream.next(), 'unzipped_too_large');
    await expect(stream.next()).resolves.toMatchObject({ done: true });
  });

  it.each([0, 8] as const)(
    'rejects bytes that do not match the CRC (method %i)',
    async (method) => {
      const content = 'stored content of the same size';
      const good = buildZip([{ name: 'a.txt', data: content, method }]);
      await expect(readAll(await openXlsxZip(good), 'a.txt')).resolves.toEqual(
        Buffer.from(content),
      );
      const bad = Buffer.from(good);
      if (method === 0) {
        const at = bad.indexOf(content);
        bad.writeUInt8(bad.readUInt8(at) ^ 0x01, at);
      } else {
        // Same size, wrong checksum in both headers.
        const crcOffsets = [14, bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16];
        for (const offset of crcOffsets)
          bad.writeUInt32LE((bad.readUInt32LE(offset) ^ 1) >>> 0, offset);
      }
      await reason((async () => readAll(await openXlsxZip(bad), 'a.txt'))(), 'corrupt_zip');
    },
  );

  it('rejects a stream shorter than its declared size and a missing entry', async () => {
    const zip = await openXlsxZip(buildZip([{ name: 'a', data: 'x', declaredSize: 2 }]));
    await reason(readAll(zip, 'a'), 'corrupt_zip');
    await reason(readAll(zip, 'missing'), 'invalid_workbook');
  });

  it('sanitizes invalid local header errors', async () => {
    const input = buildZip([{ name: 'a', data: 'data' }]);
    input.writeUInt16LE(0xffff, 26);
    await reason(openXlsxZip(input), 'corrupt_zip');
  });

  it('sanitizes invalid deflate data errors', async () => {
    const input = buildZip([{ name: 'a', data: 'data' }]);
    input[31] = 0x07; // BFINAL=1 with the reserved DEFLATE block type.
    const zip = await openXlsxZip(input);
    await reason(readAll(zip, 'a'), 'corrupt_zip');
  });

  it('rejects a local header without the local file signature', async () => {
    const input = buildZip([
      { name: 'a', data: 'A', method: 0 },
      { name: 'b', data: 'B', method: 0 },
    ]);
    input.writeUInt32LE(0, 32); // B: local header starts at 32.
    await reason(openXlsxZip(input), 'corrupt_zip');
  });

  it('rejects a last record that runs into the central directory through its local extra', async () => {
    const input = buildZip([{ name: 'a', data: 'A', method: 0 }]);
    // Real layout: record [0,32), central directory from 32. Claiming 4 local extra bytes
    // moves the data to [35,36), still inside the input but inside the central directory.
    input.writeUInt16LE(4, 28);
    await reason(openXlsxZip(input), 'corrupt_zip');
  });

  it('rejects a local-extra overlap whose next local header is valid inside the extra', async () => {
    // B's whole valid local record (header [0,30), name, data) as buildZip writes it.
    const bLocal = buildZip([{ name: 'b', data: 'B', method: 0 }]).subarray(0, 32);
    // A: local header [0,30), name [30,31), extra [31,64) = one filler byte + B's local record,
    // data [64,65). B's real record follows at 65. Without the extra length A would end at 32.
    const localExtra = Buffer.concat([Buffer.from([0]), bLocal]);
    const entries = (offset?: number): ZipFixtureEntry[] => [
      { name: 'a', data: 'A', method: 0, localExtra },
      { name: 'b', data: 'B', method: 0, offset },
    ];
    const overlapped = buildZip(entries(32));
    expect(overlapped.readUInt32LE(32)).toBe(0x04034b50);
    expect(overlapped.subarray(32, 64)).toEqual(bLocal);
    await reason(openXlsxZip(overlapped), 'corrupt_zip');

    // Control: the same layout with B at its real offset after A's data is accepted.
    const zip = await openXlsxZip(buildZip(entries()));
    expect((await readAll(zip, 'a')).toString()).toBe('A');
    expect((await readAll(zip, 'b')).toString()).toBe('B');
  });

  it('rejects a data-descriptor overlap whose next local header is valid inside the descriptor', () => {
    const LOCAL_SIGNATURE = 0x04034b50;
    // A: local header [0,30), name [30,31), data [31,32), unsigned 12-byte descriptor [32,44).
    // A's central crc32 equals the local header signature, so B's valid local header can start
    // at 32, inside the descriptor. Without the descriptor length A would end at 32.
    const build = (bOffset: number) => {
      const bytes = Buffer.alloc(bOffset + 32);
      bytes.writeUInt32LE(LOCAL_SIGNATURE, 0);
      bytes.writeUInt16LE(0x8, 6);
      bytes.writeUInt16LE(1, 26);
      bytes.write('a', 30);
      bytes.write('A', 31);
      bytes.writeUInt32LE(LOCAL_SIGNATURE, 32); // descriptor crc32
      bytes.writeUInt32LE(1, 36); // descriptor compressed size
      bytes.writeUInt32LE(1, 40); // descriptor uncompressed size
      // B's local header; at 32 its version/flags/method fields share the descriptor's sizes.
      bytes.writeUInt32LE(LOCAL_SIGNATURE, bOffset);
      bytes.writeUInt16LE(1, bOffset + 26);
      bytes.writeUInt16LE(0, bOffset + 28);
      bytes.write('b', bOffset + 30);
      bytes.write('B', bOffset + 31);
      const entries = [
        {
          relativeOffsetOfLocalHeader: 0,
          generalPurposeBitFlag: 0x8,
          crc32: LOCAL_SIGNATURE,
          compressedSize: 1,
          uncompressedSize: 1,
        },
        {
          relativeOffsetOfLocalHeader: bOffset,
          generalPurposeBitFlag: 0,
          crc32: crc32('B'),
          compressedSize: 1,
          uncompressedSize: 1,
        },
      ];
      return { bytes, entries, centralDirectoryStart: bOffset + 32 };
    };
    const overlapped = build(32);
    expect(overlapped.bytes.readUInt16LE(38) & 0x8).toBe(0); // B itself has no descriptor.
    expect(
      hasDisjointRecords(overlapped.bytes, overlapped.entries, overlapped.centralDirectoryStart),
    ).toBe(false);

    // Control: the same layout with B moved to A's real end (44) is accepted.
    const disjoint = build(44);
    expect(
      hasDisjointRecords(disjoint.bytes, disjoint.entries, disjoint.centralDirectoryStart),
    ).toBe(true);
  });

  it('accepts and reads valid local extras and data descriptors', async () => {
    const withExtra = await openXlsxZip(
      buildZip([
        {
          name: 'extra',
          data: 'local extra data',
          method: 0,
          localExtra: Buffer.from([0xfe, 0xca, 0x04, 0x00, 0xde, 0xad, 0xbe, 0xef]),
        },
      ]),
    );
    expect((await readAll(withExtra, 'extra')).toString()).toBe('local extra data');

    const withDescriptor = await openXlsxZip(
      buildZip([{ name: 'descriptor', data: 'descriptor data', method: 0, dataDescriptor: true }]),
    );
    expect((await readAll(withDescriptor, 'descriptor')).toString()).toBe('descriptor data');
  });

  it.each([
    ['unsigned 12-byte', false, 4],
    ['signed zip64 24-byte', true, 8],
    ['unsigned zip64 20-byte', false, 8],
  ] as const)('accepts and reads an %s data descriptor', async (_form, signed, width) => {
    const zip = await openXlsxZip(
      buildZip([
        { name: 'a', data: 'A', method: 0, dataDescriptor: descriptor('A', { signed, width }) },
        { name: 'b', data: 'B', method: 0 },
      ]),
    );
    expect((await readAll(zip, 'a')).toString()).toBe('A');
    expect((await readAll(zip, 'b')).toString()).toBe('B');
  });

  it.each(['crc', 'compressedSize', 'uncompressedSize'] as const)(
    'rejects a data descriptor whose %s differs from the central directory',
    async (field) => {
      for (const signed of [true, false]) {
        const input = buildZip([
          {
            name: 'a',
            data: 'A',
            method: 0,
            dataDescriptor: descriptor('A', { signed, width: 4, wrong: field }),
          },
        ]);
        await reason(openXlsxZip(input), 'corrupt_zip');
      }
    },
  );

  it('rejects a data descriptor that runs into the central directory', async () => {
    const input = buildZip([{ name: 'a', data: 'A', method: 0, dataDescriptor: new Uint8Array() }]);
    // Bit 3 is set but no descriptor exists: the bytes after the data are the central directory.
    await reason(openXlsxZip(input), 'corrupt_zip');
  });

  it('rejects duplicate names, unsafe paths, overlapping records and unsupported methods', async () => {
    const invalidEntries: ZipFixtureEntry[][] = [
      [
        { name: 'a', data: 'x' },
        { name: 'A', data: 'y' },
      ],
      [{ name: '../a', data: 'x' }],
      [{ name: 'a\\b', data: 'x' }],
      [{ name: 'a\u0001b', data: 'x' }],
      [{ name: 'a', data: 'x', method: 12 as ZipFixtureEntry['method'] }],
      [
        { name: 'a', data: 'x' },
        { name: 'b', data: 'y', offset: 0 },
      ],
    ];
    for (const entries of invalidEntries)
      await reason(openXlsxZip(buildZip(entries)), 'corrupt_zip');
  });

  it('rejects an entry count above the configured maximum', async () => {
    const zip = buildZip([
      { name: 'a', data: '' },
      { name: 'b', data: '' },
    ]);
    await reason(
      openXlsxZip(zip, {
        ...XLSX_LIMITS,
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

  it('checks the entry count before reading a malformed central directory', async () => {
    const input = buildZip([{ name: 'a', data: '' }], { entryCount: XLSX_LIMITS.maxEntries + 1 });
    input.writeUInt32LE(0, input.readUInt32LE(input.length - 6));
    await reason(openXlsxZip(input), 'too_many_entries');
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
    [
      'VBA project',
      (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/vbaProject.bin', data: 'x' }),
    ],
    [
      'VBA data',
      (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/vbaData.xml', data: 'x' }),
    ],
    [
      'macro sheet',
      (entries: ZipFixtureEntry[]) =>
        entries.push({ name: 'xl/macrosheets/sheet1.xml', data: 'x' }),
    ],
    [
      'dialog sheet',
      (entries: ZipFixtureEntry[]) =>
        entries.push({ name: 'xl/dialogsheets/sheet1.xml', data: 'x' }),
    ],
    [
      'ActiveX',
      (entries: ZipFixtureEntry[]) => entries.push({ name: 'xl/activeX/control.xml', data: 'x' }),
    ],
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
    entries[0]!.data = String(entries[0]!.data).replace(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
      contentType,
    );
    await reason(openXlsxPackage(packageBytes(entries)), 'not_xlsx');
  });

  const override = (part: string, type: string) =>
    `<Override PartName="${part}" ContentType="${type}"/>`;
  it.each([
    [
      'macro sheet override',
      override('/xl/custom/a.bin', 'application/vnd.ms-excel.macrosheet+xml'),
    ],
    ['ActiveX override', override('/xl/custom/b.bin', 'application/vnd.ms-office.activeX+xml')],
    [
      'intl macro sheet default',
      '<Default Extension="bin" ContentType="application/vnd.ms-excel.intlmacrosheet+xml"/>',
    ],
    [
      'dialog sheet override',
      override('/xl/custom/c.xml', 'application/vnd.ms-excel.dialogsheet+xml'),
    ],
  ] as const)('rejects a %s content type anywhere', async (_label, declaration) => {
    const entries = xlsxParts();
    entries[0]!.data = String(entries[0]!.data).replace('</Types>', `${declaration}</Types>`);
    await reason(openXlsxPackage(packageBytes(entries)), 'macro_enabled');
  });

  it.each([
    [1, 'http://schemas.microsoft.com/office/2006/relationships/vbaProject'],
    [3, 'http://schemas.microsoft.com/office/2006/relationships/VBAPROJECT'],
    [3, 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/activeXControl'],
    [3, 'http://schemas.microsoft.com/office/2006/relationships/activeXControlBinary'],
    [3, 'http://schemas.microsoft.com/office/2006/relationships/xlMacrosheet'],
    [3, 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/xlMacrosheet'],
    [3, 'http://schemas.microsoft.com/office/2006/relationships/xlIntlMacrosheet'],
    [3, 'http://schemas.microsoft.com/office/2006/relationships/XLMACROSHEET'],
    [3, 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/dialogsheet'],
  ] as const)('rejects a macro relationship in part %i: %s', async (index, type) => {
    // The target is a plain XML part (content type application/xml, no macro folder), so only
    // the relationship type itself can trigger the refusal.
    const entries = xlsxParts({ extra: [{ name: 'xl/custom/code.xml', data: '<a/>' }] });
    entries[index]!.data = String(entries[index]!.data).replace(
      '</Relationships>',
      `<Relationship Id="rIdX" Type="${type}" Target="${index === 1 ? 'xl/' : ''}custom/code.xml"/></Relationships>`,
    );
    await reason(openXlsxPackage(packageBytes(entries)), 'macro_enabled');
  });

  it('rejects a worksheet part without the worksheet content type', async () => {
    const entries = xlsxParts();
    entries[0]!.data = String(entries[0]!.data).replace(
      /<Override PartName="\/xl\/worksheets\/sheet1\.xml"[^>]*\/>/u,
      '',
    );
    await reason(openXlsxPackage(packageBytes(entries)), 'invalid_workbook');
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

  it.each(['1', 'true'] as const)(
    'normalizes targets from a relocated workbook with date1904=%s',
    async (date1904) => {
      const entries = xlsxParts();
      entries[0]!.data = String(entries[0]!.data).replace(
        '/xl/workbook.xml',
        '/docs/books/book.xml',
      );
      entries[1]!.data = String(entries[1]!.data).replace(
        'xl/workbook.xml',
        '/docs/./books/book.xml',
      );
      entries[2]!.name = 'docs/books/book.xml';
      entries[2]!.data = String(entries[2]!.data)
        .replace('date1904="0"', `date1904="${date1904}"`)
        .replace('xmlns:r', 'xmlns:rel')
        .replaceAll('r:id', 'rel:id');
      entries[3]!.name = 'docs/books/_rels/book.xml.rels';
      entries[3]!.data = String(entries[3]!.data)
        .replace('Target="worksheets/sheet1.xml"', 'Target="../../xl/./worksheets/sheet1.xml"')
        .replace('Target="sharedStrings.xml"', 'Target="/xl/sharedStrings.xml"')
        .replace('Target="styles.xml"', 'Target="../../xl/styles.xml"');
      await expect(openXlsxPackage(packageBytes(entries))).resolves.toMatchObject({
        sheetPath: 'xl/worksheets/sheet1.xml',
        sharedStringsPath: 'xl/sharedStrings.xml',
        stylesPath: 'xl/styles.xml',
        date1904: true,
      });
    },
  );

  it.each([
    ['missing package relationships', 1, null, 'not_xlsx'],
    ['missing office document relationship', 1, '<Relationships/>', 'not_xlsx'],
    [
      'nested office document relationship',
      1,
      '<Relationships><nested><Relationship Id="a" Type="urn:/officeDocument" Target="xl/workbook.xml"/></nested></Relationships>',
      'not_xlsx',
    ],
    [
      'nested workbook override',
      0,
      '<Types><nested><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></nested></Types>',
      'not_xlsx',
    ],
    [
      'invalid workbook root',
      2,
      '<other><sheets><sheet r:id="rId1"/></sheets></other>',
      'invalid_workbook',
    ],
    [
      'missing sheet relationship id',
      2,
      '<workbook><sheets><sheet id="rId1"/></sheets></workbook>',
      'invalid_workbook',
    ],
    [
      'ambiguous sheet relationship id',
      2,
      '<workbook><sheets><sheet r:id="rId1" x:id="rId2"/></sheets></workbook>',
      'invalid_workbook',
    ],
    ['missing workbook relationships', 3, null, 'invalid_workbook'],
    [
      'nested worksheet relationship',
      3,
      '<Relationships><nested><Relationship Id="rId1" Type="urn:/worksheet" Target="worksheets/sheet1.xml"/></nested></Relationships>',
      'invalid_workbook',
    ],
    [
      'duplicate worksheet relationship id',
      3,
      '<Relationships><Relationship Id="rId1" Type="urn:/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId1" Type="urn:/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      'invalid_workbook',
    ],
  ] as const)('rejects %s', async (_label, index, xml, expected) => {
    const entries = xlsxParts();
    if (xml === null) entries.splice(index, 1);
    else entries[index]!.data = xml;
    await reason(openXlsxPackage(packageBytes(entries)), expected);
  });

  it.each([
    [1, 'Target="xl/workbook.xml"', 'Target="xl/workbook.xml" TargetMode="External"'],
    [1, 'Target="xl/workbook.xml"', 'Target="../xl/workbook.xml"'],
    [3, 'Target="sharedStrings.xml"', 'Target="sharedStrings.xml" TargetMode="External"'],
    [3, 'Target="sharedStrings.xml"', 'Target="../../strings.xml"'],
    [3, 'Target="styles.xml"', 'Target="missing.xml"'],
  ] as const)('rejects unsafe targets in relationship part %i', async (index, before, after) => {
    const entries = xlsxParts();
    entries[index]!.data = String(entries[index]!.data).replace(before, after);
    await reason(openXlsxPackage(packageBytes(entries)), 'invalid_workbook');
  });

  it('rejects a missing workbook part', async () => {
    const entries = xlsxParts();
    entries.splice(2, 1);
    await reason(openXlsxPackage(packageBytes(entries)), 'invalid_workbook');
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
    [
      'external target',
      'Target="worksheets/sheet1.xml"',
      'Target="https://example.invalid/sheet.xml" TargetMode="External"',
    ],
    ['root traversal', 'Target="worksheets/sheet1.xml"', 'Target="../../outside.xml"'],
    ['missing part', 'Target="worksheets/sheet1.xml"', 'Target="worksheets/missing.xml"'],
    [
      'chartsheet',
      'relationships/worksheet" Target="worksheets/sheet1.xml',
      'relationships/chartsheet" Target="worksheets/sheet1.xml',
    ],
  ] as const)('rejects invalid worksheet relationship: %s', async (_label, before, after) => {
    const entries = xlsxParts();
    entries[3]!.data = String(entries[3]!.data).replace(before, after);
    await reason(openXlsxPackage(packageBytes(entries)), 'invalid_workbook');
  });

  it('rejects an oversize [Content_Types].xml made of small valid elements', async () => {
    const entries = xlsxParts();
    const original = entries[0]!.data as string;
    // About 2.4 MiB of tiny elements: no single token is large, only the part total is.
    entries[0]!.data = original.replace('</Types>', `${'<a/>'.repeat(600_000)}</Types>`);
    await reason(openXlsxPackage(packageBytes(entries)), 'invalid_xml');
    // Control: the unpadded part opens.
    await expect(openXlsxPackage(packageBytes(xlsxParts()))).resolves.toBeDefined();
  });

  it('rejects a package whose content-types root is not Types', async () => {
    const entries = xlsxParts();
    entries[0]!.data = '<Other/>';
    await reason(openXlsxPackage(packageBytes(entries)), 'not_xlsx');
  });
});

describe('safe streaming XML parser', () => {
  it('uses local element names while preserving prefixed attribute names', async () => {
    const events: unknown[] = [];
    await parseXml(
      xmlChunks(Buffer.from('<x:root xmlns:x="urn:x" r:id="one"><x:child/></x:root>')),
      {
        open: (name, attrs) => events.push(['open', name, attrs]),
        close: (name) => events.push(['close', name]),
      },
    );
    expect(events).toEqual([
      ['open', 'root', { 'xmlns:x': 'urn:x', 'r:id': 'one' }],
      ['open', 'child', {}],
      ['close', 'child'],
      ['close', 'root'],
    ]);
  });

  it('accepts exactly 64 levels and 64 attributes and resets the attribute count per element', async () => {
    const attrs = Array.from({ length: 64 }, (_, i) => `a${i}="v"`).join(' ');
    const xml = `<x>${'<x>'.repeat(62)}<x ${attrs}/><x ${attrs}/>${'</x>'.repeat(62)}</x>`;
    await expect(parseXml(xmlChunks(Buffer.from(xml)), {})).resolves.toBeUndefined();
  });

  it.each([
    '<!DOCTYPE x [<!ENTITY a "ha"><!ENTITY b "&a;&a;">]><x>&b;</x>',
    '<!DOCTYPE x [<!ENTITY x SYSTEM "file:///etc/passwd">]><x>&x;</x>',
    '<x>&unknown;</x>',
    '<root><child></root>',
    '<root>',
    `${'<x>'.repeat(65)}${'</x>'.repeat(65)}`,
    `<x ${Array.from({ length: 65 }, (_, i) => `a${i}="v"`).join(' ')}/>`,
  ] as const)('rejects unsafe or malformed XML', async (xml) => {
    await reason(parseXml(xmlChunks(Buffer.from(xml)), {}), 'invalid_xml');
  });

  it.each([
    Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x78, 0x00, 0x2f, 0x00, 0x3e, 0x00]),
    Buffer.from([0x3c, 0x78, 0x3e, 0xc3, 0x28, 0x3c, 0x2f, 0x78, 0x3e]),
    Buffer.from([0x3c, 0x78, 0x2f, 0x3e, 0xc3]),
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

  it('sanitizes non-XlsxError failures from handlers and chunk sources', async () => {
    const error = new Error('Nguyễn Mồi 0912345678');
    await reason(
      parseXml(xmlChunks(Buffer.from('<x/>')), {
        open() {
          throw error;
        },
      }),
      'invalid_xml',
    );
    async function* brokenChunks(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('<x>');
      throw error;
    }
    await reason(parseXml(brokenChunks(), {}), 'invalid_xml');
  });

  describe('single-token bound', () => {
    const MiB = 1024 * 1024;
    const forms = [
      ['text of carriage returns', '<a>', '\r', '</a>'],
      ['comment', '<a><!--', '-a', '--></a>'],
      ['CDATA', '<a><![CDATA[', ']a', ']]></a>'],
    ] as const;

    function tracked(parts: readonly Uint8Array[]) {
      const state = { requested: 0, finished: false };
      async function* chunks(): AsyncGenerator<Uint8Array> {
        for (const part of parts) {
          state.requested++;
          yield part;
        }
        state.finished = true;
      }
      return { chunks: chunks(), state };
    }

    it.each(forms)(
      'rejects a huge %s delivered in many chunks early',
      async (_form, open, unit, close) => {
        const piece = Buffer.from(unit.repeat((64 * 1024) / unit.length));
        const parts = [
          Buffer.from(open),
          ...Array.from({ length: 64 }, () => piece),
          Buffer.from(close),
        ];
        const { chunks, state } = tracked(parts);
        await reason(parseXml(chunks, {}), 'invalid_xml');
        expect(state.finished).toBe(false);
        expect(state.requested).toBeLessThan(parts.length);
      },
    );

    it.each(forms)('rejects a huge %s delivered as one chunk', async (_form, open, unit, close) => {
      const huge = Buffer.from(open + unit.repeat((4 * MiB) / unit.length));
      const { chunks, state } = tracked([huge, Buffer.from(close)]);
      await reason(parseXml(chunks, {}), 'invalid_xml');
      expect(state.finished).toBe(false);
      expect(state.requested).toBe(1);
    });

    it('accepts a long but legal text node', async () => {
      const body = 'x'.repeat(200_000);
      const input = Buffer.from(`<a>${body}</a>`);
      const parts = Array.from({ length: Math.ceil(input.byteLength / 4096) }, (_, i) =>
        input.subarray(i * 4096, (i + 1) * 4096),
      );
      const seen: string[] = [];
      await parseXml(tracked(parts).chunks, { text: (text) => seen.push(text) });
      expect(seen.join('')).toBe(body);
    });

    it('accepts a document far over 1 MiB made of many small elements', async () => {
      const input = Buffer.from(`<r>${'<c>v</c>'.repeat(400_000)}</r>`);
      expect(input.byteLength).toBeGreaterThan(3 * MiB);
      let closes = 0;
      const handlers = {
        close: () => {
          closes++;
        },
      };
      await parseXml(tracked([input]).chunks, handlers);
      const parts = Array.from({ length: Math.ceil(input.byteLength / 100_000) }, (_, i) =>
        input.subarray(i * 100_000, (i + 1) * 100_000),
      );
      await parseXml(tracked(parts).chunks, handlers);
      expect(closes).toBe(2 * 400_001);
    });

    it('applies a total byte cap only when the caller asks for one', async () => {
      const input = Buffer.from(`<r>${'<c/>'.repeat(10_000)}</r>`);
      await expect(parseXml(tracked([input]).chunks, {})).resolves.toBeUndefined();
      const { chunks, state } = tracked([input, Buffer.from(' ')]);
      await reason(parseXml(chunks, {}, { maxTotalBytes: 1024 }), 'invalid_xml');
      expect(state.finished).toBe(false);
    });
  });

  it('bounds the element count and stops at the deadline only when asked', async () => {
    const xml = Buffer.from('<a><b/><c/></a>');
    await expect(parseXml(xmlChunks(xml), {}, { maxElements: 3 })).resolves.toBeUndefined();
    await reason(parseXml(xmlChunks(xml), {}, { maxElements: 2 }), 'invalid_xml');
    await reason(parseXml(xmlChunks(xml), {}, { deadline: performance.now() - 1 }), 'too_slow');
    await expect(
      parseXml(xmlChunks(xml), {}, { deadline: performance.now() + 60_000 }),
    ).resolves.toBeUndefined();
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
