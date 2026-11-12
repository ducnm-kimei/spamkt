// Clinical photo content check and metadata removal (S3-12g, US-CUS-09/10, invariant 7: no EXIF,
// no location). The type comes from the bytes, never from the client. JPEG/PNG are decoded and
// re-encoded by sharp without any metadata. sharp in this image cannot decode HEIC/HEVC, so a HEIC
// keeps its image data and only the payloads of its Exif, `mime` (XMP) and `uri ` items are zeroed in
// place, found through the ISO-BMFF `meta` box (iinf + iloc); other top-level boxes are refused. The parser fails closed: anything it does not fully
// understand returns null and the photo is refused.
import { sniffMediaType } from '@spamkt/shared';
import sharp from 'sharp';
import type { ClinicalPhotoType } from '../../../platform/storage/clinical-storage.js';

sharp.cache(false);

export function sniffClinicalImage(bytes: Uint8Array): ClinicalPhotoType | undefined {
  const type = sniffMediaType(bytes);
  return type === 'image/jpeg' || type === 'image/png' || type === 'image/heic' ? type : undefined;
}

/** Metadata-free bytes of the same type, or null when the bytes are not a readable `mime` image. */
export async function scrubClinicalImage(
  bytes: Uint8Array,
  mime: ClinicalPhotoType,
): Promise<Uint8Array | null> {
  if (sniffClinicalImage(bytes) !== mime) return null;
  if (mime === 'image/heic') return scrubHeifMetadata(bytes);
  try {
    const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'error' })
      .timeout({ seconds: 10 })
      .rotate();
    return await (mime === 'image/jpeg' ? image.jpeg({ quality: 90 }) : image.png()).toBuffer();
  } catch {
    return null;
  }
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx']);
// Only these top-level boxes may appear; anything else (uuid, moov, …) could carry metadata.
const TOP_LEVEL_BOXES = new Set(['ftyp', 'meta', 'mdat', 'free', 'skip']);
// Item types whose payload is zeroed. Every `mime` and `uri ` item counts, whatever its declared
// content type (fail closed: XMP may be declared with parameters or under another name).
const METADATA_ITEM_TYPES = new Set(['Exif', 'mime', 'uri ']);

class Malformed extends Error {}
interface Box {
  readonly type: string;
  readonly start: number;
  readonly body: number;
  readonly end: number;
}

class Reader {
  constructor(
    private readonly bytes: Uint8Array,
    private readonly view: DataView,
    public pos: number,
    private readonly end: number,
  ) {}
  private take(n: number): number {
    if (this.pos + n > this.end) throw new Malformed();
    const at = this.pos;
    this.pos += n;
    return at;
  }
  skip(n: number): void {
    this.take(n);
  }
  u8(): number {
    return this.view.getUint8(this.take(1));
  }
  u16(): number {
    return this.view.getUint16(this.take(2));
  }
  u32(): number {
    return this.view.getUint32(this.take(4));
  }
  /** An unsigned field of 0, 4 or 8 bytes, below 2^53. */
  uint(size: number): number {
    if (size === 0) return 0;
    if (size === 4) return this.u32();
    if (size !== 8) throw new Malformed();
    const hi = this.u32();
    const lo = this.u32();
    if (hi >= 0x200000) throw new Malformed();
    return hi * 0x1_0000_0000 + lo;
  }
  fourcc(): string {
    const at = this.take(4);
    return String.fromCharCode(...this.bytes.subarray(at, at + 4));
  }
  done(): boolean {
    return this.pos === this.end;
  }
}

/**
 * Copy of a HEIC file with every Exif and XMP item payload overwritten by zeros (same length), or
 * null when the structure is not fully understood. Pure, no library.
 */
export function scrubHeifMetadata(input: Uint8Array): Uint8Array | null {
  try {
    return scrubHeif(new Uint8Array(input));
  } catch {
    return null;
  }
}

function scrubHeif(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const reader = (box: Box) => new Reader(bytes, view, box.body, box.end);
  const top = readBoxes(view, 0, bytes.length, true);
  if (top.some((box) => !TOP_LEVEL_BOXES.has(box.type))) throw new Malformed();
  const ftyp = top[0];
  if (ftyp?.type !== 'ftyp' || !HEIC_BRANDS.has(reader(ftyp).fourcc())) throw new Malformed();
  const meta = only(top, 'meta');
  const metaReader = reader(meta);
  if (metaReader.u8() !== 0) throw new Malformed();
  metaReader.skip(3);
  const children = readBoxes(view, metaReader.pos, meta.end, false);
  const targets = metadataItems(reader, view, only(children, 'iinf'));
  const locations = itemLocations(reader(only(children, 'iloc')));

  const ranges: [number, number][] = [];
  for (const id of targets) {
    const location = locations.get(id);
    if (location === undefined || location.method !== 0 || location.dataRef !== 0)
      throw new Malformed();
    if (location.extents.length === 0) throw new Malformed();
    for (const [offset, length] of location.extents) {
      const start = location.base + offset;
      const end = start + length;
      if (length <= 0 || end > bytes.length) throw new Malformed();
      // Never inside the boxes just parsed: the payload must be data, not structure.
      if (start < ftyp.end || (start < meta.end && end > meta.start)) throw new Malformed();
      ranges.push([start, end]);
    }
  }
  for (const [start, end] of ranges) bytes.fill(0, start, end);
  return bytes;
}

function readBoxes(view: DataView, from: number, to: number, topLevel: boolean): Box[] {
  const boxes: Box[] = [];
  let at = from;
  while (at < to) {
    if (to - at < 8) throw new Malformed();
    let size = view.getUint32(at);
    const type = String.fromCharCode(
      view.getUint8(at + 4),
      view.getUint8(at + 5),
      view.getUint8(at + 6),
      view.getUint8(at + 7),
    );
    let header = 8;
    if (size === 1) {
      if (to - at < 16) throw new Malformed();
      const hi = view.getUint32(at + 8);
      if (hi >= 0x200000) throw new Malformed(); // largesize at or above 2^53
      size = hi * 0x1_0000_0000 + view.getUint32(at + 12);
      header = 16;
    } else if (size === 0) {
      // "to the end of the file": only a final top-level mdat.
      if (!topLevel || type !== 'mdat') throw new Malformed();
      size = to - at;
    }
    if (size < header || size > to - at) throw new Malformed();
    boxes.push({ type, start: at, body: at + header, end: at + size });
    at += size;
  }
  return boxes;
}

function only(boxes: Box[], type: string): Box {
  const found = boxes.filter((box) => box.type === type);
  if (found.length !== 1 || found[0] === undefined) throw new Malformed();
  return found[0];
}

/** Ids of every `Exif`, `mime` and `uri ` item (EXIF, XMP and any other declared metadata). */
function metadataItems(reader: (box: Box) => Reader, view: DataView, iinf: Box): Set<number> {
  const r = reader(iinf);
  const version = r.u8();
  r.skip(3);
  const count = version === 0 ? r.u16() : r.u32();
  const entries = readBoxes(view, r.pos, iinf.end, false);
  if (entries.length !== count) throw new Malformed();
  const seen = new Set<number>();
  const targets = new Set<number>();
  for (const entry of entries) {
    if (entry.type !== 'infe') throw new Malformed();
    const e = reader(entry);
    const infeVersion = e.u8();
    e.skip(3);
    if (infeVersion !== 2 && infeVersion !== 3) throw new Malformed();
    const id = infeVersion === 2 ? e.u16() : e.u32();
    e.skip(2); // item_protection_index
    const itemType = e.fourcc();
    if (seen.has(id)) throw new Malformed();
    seen.add(id);
    if (METADATA_ITEM_TYPES.has(itemType)) targets.add(id);
  }
  return targets;
}

interface Location {
  readonly method: number;
  readonly dataRef: number;
  readonly base: number;
  readonly extents: [number, number][];
}

function itemLocations(r: Reader): Map<number, Location> {
  const version = r.u8();
  r.skip(3);
  if (version > 2) throw new Malformed();
  const sizes = r.u8();
  const more = r.u8();
  const offsetSize = sizes >> 4;
  const lengthSize = sizes & 0x0f;
  const baseSize = more >> 4;
  const indexSize = version === 0 ? 0 : more & 0x0f;
  for (const size of [offsetSize, lengthSize, baseSize, indexSize])
    if (size !== 0 && size !== 4 && size !== 8) throw new Malformed();
  const count = version < 2 ? r.u16() : r.u32();
  const locations = new Map<number, Location>();
  for (let i = 0; i < count; i += 1) {
    const id = version < 2 ? r.u16() : r.u32();
    const method = version === 0 ? 0 : r.u16() & 0x0f;
    const dataRef = r.u16();
    const base = r.uint(baseSize);
    const extentCount = r.u16();
    const extents: [number, number][] = [];
    for (let n = 0; n < extentCount; n += 1) {
      if (indexSize > 0) r.uint(indexSize);
      const offset = r.uint(offsetSize);
      extents.push([offset, r.uint(lengthSize)]);
    }
    if (locations.has(id)) throw new Malformed();
    locations.set(id, { method, dataRef, base, extents });
  }
  if (!r.done()) throw new Malformed();
  return locations;
}
