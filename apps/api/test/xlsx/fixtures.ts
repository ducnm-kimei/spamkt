import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipFixtureEntry {
  name: string;
  data: Uint8Array | string;
  method?: 0 | 8;
  flags?: number;
  localExtra?: Uint8Array | string;
  /** `true` writes a signed 16-byte descriptor; given bytes are written verbatim. */
  dataDescriptor?: boolean | Uint8Array;
  declaredSize?: number;
  offset?: number;
  zip64?: bigint;
}

export interface ZipFixtureOptions {
  entryCount?: number;
}

function bytes(value: Uint8Array | string): Buffer {
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
}

export function buildZip(
  entries: readonly ZipFixtureEntry[],
  options: ZipFixtureOptions = {},
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = bytes(entry.data);
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const localExtra = bytes(entry.localExtra ?? new Uint8Array());
    const dataDescriptor = entry.dataDescriptor ?? false;
    const flags = (entry.flags ?? 0) | 0x800 | (dataDescriptor === false ? 0 : 0x8);
    const declared =
      entry.zip64 === undefined ? (entry.declaredSize ?? data.byteLength) : 0xffffffff;
    const crc = crc32(data);
    const local = Buffer.alloc(30 + name.byteLength + localExtra.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(dataDescriptor !== false ? 0 : crc, 14);
    local.writeUInt32LE(dataDescriptor !== false ? 0 : compressed.byteLength, 18);
    local.writeUInt32LE(dataDescriptor !== false ? 0 : declared, 22);
    local.writeUInt16LE(name.byteLength, 26);
    local.writeUInt16LE(localExtra.byteLength, 28);
    name.copy(local, 30);
    localExtra.copy(local, 30 + name.byteLength);
    const descriptor =
      typeof dataDescriptor === 'boolean'
        ? Buffer.alloc(dataDescriptor ? 16 : 0)
        : Buffer.from(dataDescriptor);
    if (dataDescriptor === true) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(compressed.byteLength, 8);
      descriptor.writeUInt32LE(declared, 12);
    }
    locals.push(local, compressed, descriptor);

    const extra = entry.zip64 === undefined ? Buffer.alloc(0) : Buffer.alloc(12);
    if (entry.zip64 !== undefined) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(entry.zip64, 4);
    }
    const central = Buffer.alloc(46 + name.byteLength + extra.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.byteLength, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt16LE(extra.byteLength, 30);
    central.writeUInt32LE(entry.offset ?? localOffset, 42);
    name.copy(central, 46);
    extra.copy(central, 46 + name.byteLength);
    centrals.push(central);
    localOffset += local.byteLength + compressed.byteLength + descriptor.byteLength;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.entryCount ?? entries.length, 8);
  end.writeUInt16LE(options.entryCount ?? entries.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export interface XlsxPartsOptions {
  sheetXml?: string;
  sharedStringsXml?: string;
  stylesXml?: string;
  workbookXml?: string;
  extra?: readonly ZipFixtureEntry[];
}

export function xlsxParts(options: XlsxPartsOptions = {}): ZipFixtureEntry[] {
  const entries: ZipFixtureEntry[] = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      data:
        options.workbookXml ??
        `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="0"/><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data:
        options.sheetXml ??
        `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`,
    },
    {
      name: 'xl/sharedStrings.xml',
      data:
        options.sharedStringsXml ??
        `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
    },
    {
      name: 'xl/styles.xml',
      data:
        options.stylesXml ??
        `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
    },
    ...(options.extra ?? []),
  ];
  return entries;
}
