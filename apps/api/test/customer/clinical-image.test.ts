// Clinical photo content check and metadata removal (S3-12g, US-CUS-09/10, invariant 7). Pure and
// sharp only, no DB. The HEIF files are built by hand so every structural branch is exercised.
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  scrubClinicalImage,
  scrubHeifMetadata,
  sniffClinicalImage,
} from '../../src/modules/customer/clinical/clinical-image.js';

const has = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(Buffer.from(text));

describe('sniffClinicalImage', () => {
  it('accepts only jpeg, png and heic by content', async () => {
    const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
      .jpeg()
      .toBuffer();
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    expect(sniffClinicalImage(jpeg)).toBe('image/jpeg');
    expect(sniffClinicalImage(png)).toBe('image/png');
    expect(sniffClinicalImage(buildHeif().bytes)).toBe('image/heic');
    for (const other of [
      Buffer.from('plain text renamed to photo.jpg'),
      Buffer.from('GIF89a\x01\x00\x01\x00'),
      Buffer.from('RIFF\0\0\0\0WEBPVP8 '),
      Buffer.from('%PDF-1.7\n'),
      buildHeif({ brand: 'mif1' }).bytes,
      new Uint8Array(),
    ]) {
      expect(sniffClinicalImage(other)).toBeUndefined();
    }
  });
});

describe('scrubClinicalImage (jpeg/png)', () => {
  it('drops EXIF (GPS), XMP and orientation from a JPEG and applies the rotation', async () => {
    const input = await sharp({
      create: { width: 40, height: 20, channels: 3, background: 'blue' },
    })
      .withMetadata({ orientation: 6 })
      .withExif({
        IFD0: { Copyright: 'SECRET-OWNER' },
        IFD3: { GPSLatitudeRef: 'N', GPSLongitudeRef: 'E' },
      })
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF>SECRET-XMP</rdf:RDF></x:xmpmeta>')
      .jpeg()
      .toBuffer();
    const before = await sharp(input).metadata();
    expect(before.exif).toBeDefined();
    expect(before.orientation).toBe(6);
    expect(has(input, 'SECRET-OWNER')).toBe(true);

    const out = await scrubClinicalImage(input, 'image/jpeg');
    expect(out).not.toBeNull();
    const meta = await sharp(out ?? new Uint8Array()).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.orientation ?? 1).toBeLessThanOrEqual(1);
    expect([meta.width, meta.height]).toEqual([20, 40]);
    expect(has(out ?? new Uint8Array(), 'SECRET-OWNER')).toBe(false);
    expect(has(out ?? new Uint8Array(), 'SECRET-XMP')).toBe(false);
  });

  it('drops eXIf and tEXt chunks from a PNG', async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'green' } })
      .png()
      .toBuffer();
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
      return out;
    };
    const ihdrEnd = 8 + 25;
    const input = Buffer.concat([
      png.subarray(0, ihdrEnd),
      chunk('tEXt', Buffer.from('Comment\0SECRET-TEXT', 'latin1')),
      chunk('eXIf', Buffer.from('MM\0*\0\0\0\x08\0\0SECRET-EXIF', 'latin1')),
      png.subarray(ihdrEnd),
    ]);
    expect(has(input, 'eXIf')).toBe(true);
    const out = await scrubClinicalImage(input, 'image/png');
    expect(out).not.toBeNull();
    const bytes = out ?? new Uint8Array();
    expect(sniffClinicalImage(bytes)).toBe('image/png');
    for (const marker of ['eXIf', 'tEXt', 'zTXt', 'iTXt', 'SECRET-TEXT', 'SECRET-EXIF']) {
      expect(has(bytes, marker), marker).toBe(false);
    }
  });

  it('refuses a JPEG that is broken after the header, and a type mismatch', async () => {
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 0x41)]);
    expect(await scrubClinicalImage(broken, 'image/jpeg')).toBeNull();
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    expect(await scrubClinicalImage(png, 'image/jpeg')).toBeNull();
  });
});

// ---- hand-built HEIF ------------------------------------------------------------------------------
const u8 = (n: number) => Buffer.from([n]);
const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]);
};
const fullBox = (type: string, version: number, ...parts: Buffer[]) =>
  box(type, u8(version), Buffer.from([0, 0, 0]), ...parts);
const cstr = (s: string) => Buffer.from(`${s}\0`, 'latin1');

interface Item {
  id: number;
  type: string;
  contentType?: string;
  data: Buffer;
}
interface HeifOptions {
  brand?: string;
  ilocVersion?: 0 | 1 | 2;
  constructionMethod?: number;
  items?: Item[];
  /** Item ids left out of iloc. */
  notInIloc?: number[];
  /** Bytes removed from the end of the file. */
  truncate?: number;
  /** A box inserted between ftyp and meta. */
  extraTopBox?: Buffer;
}

const IMAGE: Item = { id: 1, type: 'hvc1', data: Buffer.alloc(32, 0xaa) };
const EXIF: Item = { id: 2, type: 'Exif', data: Buffer.from('\0\0\0\x06Exif\0\0MM GPS-SECRET') };
const XMP: Item = {
  id: 3,
  type: 'mime',
  contentType: 'application/rdf+xml',
  data: Buffer.from('<x:xmpmeta>XMP-SECRET</x:xmpmeta>'),
};

function buildHeif(options: HeifOptions = {}) {
  const version = options.ilocVersion ?? 1;
  const items = options.items ?? [IMAGE, EXIF, XMP];
  const ftyp = box('ftyp', Buffer.from(options.brand ?? 'heic'), u32(0), Buffer.from('mif1heic'));
  const infe = (item: Item) =>
    fullBox(
      'infe',
      2,
      u16(item.id),
      u16(0),
      Buffer.from(item.type, 'latin1'),
      cstr(''),
      // content_type (mime) or item_uri_type (uri )
      ...(item.type === 'mime' || item.type === 'uri ' ? [cstr(item.contentType ?? '')] : []),
    );
  const iinf = fullBox('iinf', 0, u16(items.length), ...items.map(infe));
  const hdlr = fullBox('hdlr', 0, u32(0), Buffer.from('pict'), Buffer.alloc(12), cstr(''));
  const inIloc = items.filter((item) => !(options.notInIloc ?? []).includes(item.id));
  const iloc = (offsets: number[]) =>
    fullBox(
      'iloc',
      version,
      u8(0x44), // offset_size 4, length_size 4
      u8(0x00), // base_offset_size 0, index_size 0
      version === 2 ? u32(inIloc.length) : u16(inIloc.length),
      ...inIloc.map((item, n) =>
        Buffer.concat([
          version === 2 ? u32(item.id) : u16(item.id),
          ...(version === 0 ? [] : [u16(options.constructionMethod ?? 0)]),
          u16(0), // data_reference_index
          u16(1), // extent_count
          u32(offsets[n] ?? 0),
          u32(item.data.length),
        ]),
      ),
    );
  const extra = options.extraTopBox ?? Buffer.alloc(0);
  const metaFor = (offsets: number[]) => fullBox('meta', 0, hdlr, iinf, iloc(offsets));
  const metaLength = metaFor([]).length; // offsets do not change sizes
  let cursor = ftyp.length + extra.length + metaLength + 8;
  const offsets = inIloc.map((item) => {
    const at = cursor;
    cursor += item.data.length;
    return at;
  });
  const mdat = box('mdat', ...inIloc.map((item) => item.data));
  const ranges = new Map<number, [number, number]>(
    inIloc.map((item, n) => [item.id, [offsets[n] ?? 0, item.data.length]]),
  );
  let bytes = Buffer.concat([ftyp, extra, metaFor(offsets), mdat]);
  if (options.truncate) bytes = bytes.subarray(0, bytes.length - options.truncate);
  return { bytes: new Uint8Array(bytes), ranges };
}

function expectOnlyZeroed(input: Uint8Array, out: Uint8Array, zeroed: [number, number][]) {
  expect(out.length).toBe(input.length);
  const inside = (i: number) => zeroed.some(([at, len]) => i >= at && i < at + len);
  for (let i = 0; i < input.length; i += 1) {
    if (inside(i)) expect(out[i], `byte ${i}`).toBe(0);
    else if (out[i] !== input[i]) expect.fail(`byte ${i} changed`);
  }
}

describe('scrubHeifMetadata', () => {
  it.each([0, 1, 2] as const)('zeroes the Exif and XMP payloads only (iloc v%i)', (version) => {
    const { bytes, ranges } = buildHeif({ ilocVersion: version });
    const copy = Uint8Array.from(bytes);
    const out = scrubHeifMetadata(bytes);
    expect(out).not.toBeNull();
    expect(bytes).toEqual(copy); // input untouched
    const r = (id: number): [number, number] => ranges.get(id) ?? [0, 0];
    expectOnlyZeroed(bytes, out ?? new Uint8Array(), [r(2), r(3)]);
    expect(has(out ?? new Uint8Array(), 'GPS-SECRET')).toBe(false);
    expect(has(out ?? new Uint8Array(), 'XMP-SECRET')).toBe(false);
  });

  it('returns an identical copy when there is no Exif/mime/uri item', () => {
    const { bytes } = buildHeif({ items: [IMAGE] });
    const out = scrubHeifMetadata(bytes);
    expect(out).toEqual(bytes);
    expect(out).not.toBe(bytes);
  });

  // Fail closed: every `mime` and `uri ` item is treated as metadata, whatever its declared type.
  it.each([
    ['mime', 'application/rdf+xml; charset=utf-8'],
    ['mime', 'application/xmp+xml'],
    ['mime', 'text/plain'],
    ['uri ', 'urn:example:xmp'],
  ])('zeroes a %s item of type %s', (type, contentType) => {
    const item: Item = { id: 3, type, contentType, data: Buffer.from('<x>GPS-SECRET</x>') };
    const { bytes, ranges } = buildHeif({ items: [IMAGE, item] });
    const out = scrubHeifMetadata(bytes);
    expect(out).not.toBeNull();
    expectOnlyZeroed(bytes, out ?? new Uint8Array(), [ranges.get(3) ?? [0, 0]]);
    expect(has(out ?? new Uint8Array(), 'GPS-SECRET')).toBe(false);
  });

  it.each(['free', 'skip'])('accepts a top-level %s box', (type) => {
    const { bytes, ranges } = buildHeif({ extraTopBox: box(type, Buffer.alloc(8)) });
    const out = scrubHeifMetadata(bytes);
    expect(out).not.toBeNull();
    const r = (id: number): [number, number] => ranges.get(id) ?? [0, 0];
    expectOnlyZeroed(bytes, out ?? new Uint8Array(), [r(2), r(3)]);
  });

  it('runs through scrubClinicalImage for image/heic', async () => {
    const { bytes } = buildHeif();
    const out = await scrubClinicalImage(bytes, 'image/heic');
    expect(out?.length).toBe(bytes.length);
    expect(has(out ?? new Uint8Array(), 'GPS-SECRET')).toBe(false);
  });

  const sizedBox = (size: number) => Buffer.concat([u32(size), Buffer.from('free'), u32(0)]);
  it.each<[string, HeifOptions]>([
    ['construction_method 1', { constructionMethod: 1 }],
    ['Exif item missing from iloc', { notInIloc: [2] }],
    ['truncated mdat (extent past the end)', { truncate: 4 }],
    ['box size 0 in the middle of the file', { extraTopBox: sizedBox(0) }],
    ['box size below 8', { extraTopBox: sizedBox(4) }],
    ['box size past the end of the file', { extraTopBox: sizedBox(0x7fffffff) }],
    ['brand mif1', { brand: 'mif1' }],
    [
      'a top-level uuid box (e.g. XMP with GPS)',
      { extraTopBox: box('uuid', Buffer.alloc(16, 0xbe), Buffer.from('<x>GPS-SECRET</x>')) },
    ],
    ['a top-level moov box', { extraTopBox: box('moov', Buffer.alloc(8)) }],
  ])('refuses %s', (_name, options) => {
    expect(scrubHeifMetadata(buildHeif(options).bytes)).toBeNull();
  });

  it('refuses files without meta, iinf or iloc, and garbage', () => {
    const ftyp = box('ftyp', Buffer.from('heic'), u32(0), Buffer.from('mif1heic'));
    const noMeta = Buffer.concat([ftyp, box('mdat', Buffer.alloc(8))]);
    const noIloc = Buffer.concat([ftyp, fullBox('meta', 0, fullBox('iinf', 0, u16(0)))]);
    const noIinf = Buffer.concat([ftyp, fullBox('meta', 0, fullBox('iloc', 1, u16(0), u16(0)))]);
    for (const bytes of [noMeta, noIloc, noIinf, Buffer.from('not a heif at all'), Buffer.alloc(0)])
      expect(scrubHeifMetadata(new Uint8Array(bytes))).toBeNull();
  });

  it('refuses an infe below version 2', () => {
    const { bytes } = buildHeif();
    const at = Buffer.from(bytes).indexOf(Buffer.from('infe'));
    const patched = Uint8Array.from(bytes);
    patched[at + 4] = 1;
    expect(scrubHeifMetadata(patched)).toBeNull();
  });
});
