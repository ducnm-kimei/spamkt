import type { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import { XLSX_LIMITS, XlsxError, type XlsxLimits } from './errors.js';
import { hasDisjointRecords } from './records.js';

export interface XlsxZip {
  readonly names: readonly string[];
  has(name: string): boolean;
  read(name: string): AsyncGenerator<Buffer>;
}

function fail(reason: ConstructorParameters<typeof XlsxError>[0]): never {
  throw new XlsxError(reason);
}

function zipFailure(error: unknown): never {
  return fail(
    error instanceof Error && /strong encryption/iu.test(error.message)
      ? 'encrypted_or_legacy'
      : 'corrupt_zip',
  );
}

export async function openXlsxZip(
  input: Uint8Array,
  limits: XlsxLimits = XLSX_LIMITS,
): Promise<XlsxZip> {
  if (input.byteLength > limits.maxInputBytes) fail('file_too_large');
  const bytes = Buffer.from(input);
  if (bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])))
    fail('encrypted_or_legacy');
  if (bytes.length < 4 || !bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])))
    fail('not_xlsx');

  let archive: yauzl.ZipFile;
  try {
    archive = await yauzl.fromBufferPromise(bytes, {
      lazyEntries: true,
      decodeStrings: true,
      strictFileNames: true,
      validateEntrySizes: false,
    });
  } catch (error) {
    zipFailure(error);
  }

  // yauzl's cursor (not in its types) is the central directory start it parsed from the end
  // records, as long as no entry has been read yet. Fail closed if it is ever absent.
  // Upgrading yauzl must re-run test/xlsx: this and the unchecked CRC below depend on it.
  const centralDirectoryStart = (archive as unknown as { readEntryCursor?: unknown })
    .readEntryCursor;

  const entries = new Map<string, yauzl.Entry>();
  let declaredTotal = 0;
  try {
    if (archive.entryCount > limits.maxEntries) fail('too_many_entries');
    if (
      typeof centralDirectoryStart !== 'number' ||
      !Number.isSafeInteger(centralDirectoryStart) ||
      centralDirectoryStart < 0 ||
      centralDirectoryStart > bytes.byteLength
    )
      fail('corrupt_zip');
    for await (const entry of archive.eachEntry()) {
      const name = entry.fileName;
      const folded = name.toLowerCase();
      if ((entry.generalPurposeBitFlag & (0x1 | 0x40)) !== 0) fail('encrypted_or_legacy');
      if (
        (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) ||
        !name ||
        [...name].some((char) => char.charCodeAt(0) < 0x20) ||
        name.includes('\\') ||
        name.startsWith('/') ||
        name.split('/').includes('..') ||
        entries.has(folded)
      )
        fail('corrupt_zip');
      const { uncompressedSize: size, compressedSize, relativeOffsetOfLocalHeader: offset } = entry;
      if (!Number.isFinite(size) || size < 0) fail('corrupt_zip');
      if (size > limits.maxUnzippedBytes || declaredTotal > limits.maxUnzippedBytes - size)
        fail('unzipped_too_large');
      if (
        !Number.isSafeInteger(size) ||
        !Number.isSafeInteger(compressedSize) ||
        compressedSize < 0 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        fail('corrupt_zip');
      declaredTotal += size;
      if (!Number.isSafeInteger(declaredTotal)) fail('unzipped_too_large');
      entries.set(folded, entry);
    }

    if (!hasDisjointRecords(bytes, [...entries.values()], centralDirectoryStart))
      fail('corrupt_zip');
  } catch (error) {
    archive.close();
    if (error instanceof XlsxError) throw error;
    zipFailure(error);
  }

  let actualTotal = 0;
  return {
    names: Object.freeze([...entries.values()].map((entry) => entry.fileName)),
    has: (name) => entries.has(name.toLowerCase()),
    async *read(name: string): AsyncGenerator<Buffer> {
      const entry = entries.get(name.toLowerCase());
      if (!entry) fail('invalid_workbook');
      let stream: Readable;
      try {
        stream = await archive.openReadStreamPromise(entry);
      } catch (error) {
        zipFailure(error);
      }
      let readSize = 0;
      let crc = 0;
      let complete = false;
      try {
        for await (const chunk of stream) {
          readSize += chunk.byteLength;
          crc = crc32(chunk as Buffer, crc);
          actualTotal += chunk.byteLength;
          if (actualTotal > limits.maxUnzippedBytes) {
            stream.destroy();
            fail('unzipped_too_large');
          }
          yield Buffer.from(chunk);
        }
        complete = true;
        if (readSize !== entry.uncompressedSize) fail('corrupt_zip');
        // yauzl does not check the CRC; the central directory value is the one compared.
        if (crc >>> 0 !== entry.crc32 >>> 0) fail('corrupt_zip');
      } catch (error) {
        stream.destroy();
        if (error instanceof XlsxError) throw error;
        zipFailure(error);
      } finally {
        if (!complete) stream.destroy();
      }
    },
  };
}
