const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const LOCAL_HEADER_SIZE = 30;
const DESCRIPTOR_SIGNATURE = 0x08074b50;
const DESCRIPTOR_FLAG = 0x8;

/** Values of one entry as declared by the central directory. */
export interface CentralRecord {
  readonly relativeOffsetOfLocalHeader: number;
  readonly generalPurposeBitFlag: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
}

/** Longest descriptor form at `at` that repeats the central values, if any. */
function descriptorLength(bytes: Buffer, at: number, entry: CentralRecord): number | undefined {
  // Longest first: [signature bytes, size field width] gives 24, 20, 16 and 12 bytes.
  for (const [start, width] of [
    [4, 8],
    [0, 8],
    [4, 4],
    [0, 4],
  ] as const) {
    const length = start + 4 + 2 * width;
    if (at + length > bytes.byteLength) continue;
    if (start !== 0 && bytes.readUInt32LE(at) !== DESCRIPTOR_SIGNATURE) continue;
    const size = (position: number): bigint =>
      width === 8 ? bytes.readBigUInt64LE(position) : BigInt(bytes.readUInt32LE(position));
    if (
      bytes.readUInt32LE(at + start) === entry.crc32 &&
      size(at + start + 4) === BigInt(entry.compressedSize) &&
      size(at + start + 4 + width) === BigInt(entry.uncompressedSize)
    )
      return length;
  }
  return undefined;
}

/**
 * Offset just past the whole local record (header, name, extra, data, descriptor), measured from
 * the local header that the ZIP reader follows. Undefined when the header or descriptor is invalid.
 */
function localRecordEnd(bytes: Buffer, entry: CentralRecord): number | undefined {
  const offset = entry.relativeOffsetOfLocalHeader;
  if (offset + LOCAL_HEADER_SIZE > bytes.byteLength) return undefined;
  if (bytes.readUInt32LE(offset) !== LOCAL_HEADER_SIGNATURE) return undefined;
  const dataEnd =
    offset +
    LOCAL_HEADER_SIZE +
    bytes.readUInt16LE(offset + 26) +
    bytes.readUInt16LE(offset + 28) +
    entry.compressedSize;
  const flags = entry.generalPurposeBitFlag | bytes.readUInt16LE(offset + 6);
  if ((flags & DESCRIPTOR_FLAG) === 0) return dataEnd;
  const length = descriptorLength(bytes, dataEnd, entry);
  return length === undefined ? undefined : dataEnd + length;
}

/** True when every local record is valid and ends before the next one and the central directory. */
export function hasDisjointRecords(
  bytes: Buffer,
  entries: readonly CentralRecord[],
  centralDirectoryStart: number,
): boolean {
  const sorted = [...entries].sort(
    (left, right) => left.relativeOffsetOfLocalHeader - right.relativeOffsetOfLocalHeader,
  );
  return sorted.every((entry, index) => {
    const end = localRecordEnd(bytes, entry);
    const next = sorted[index + 1]?.relativeOffsetOfLocalHeader ?? centralDirectoryStart;
    return end !== undefined && end <= Math.min(next, centralDirectoryStart);
  });
}
