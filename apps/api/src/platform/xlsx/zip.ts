import type { Readable } from 'node:stream';
import yauzl from 'yauzl';
import { XLSX_LIMITS, XlsxError, type XlsxLimits } from './errors.js';

export interface XlsxZip {
  readonly names: readonly string[];
  has(name: string): boolean;
  read(name: string): AsyncGenerator<Buffer>;
}

interface IndexedEntry {
  readonly name: string;
  readonly entry: yauzl.Entry;
  readonly size: number;
  readonly compressedSize: number;
  readonly offset: number;
}

const fail = (reason: ConstructorParameters<typeof XlsxError>[0]): never => {
  throw new XlsxError(reason);
};

const zipFailure = (error: unknown): never =>
  fail(error instanceof Error && /strong encryption/iu.test(error.message) ? 'encrypted_or_legacy' : 'corrupt_zip');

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

  const entries: IndexedEntry[] = [];
  const foldedNames = new Set<string>();
  let declaredTotal = 0;
  try {
    if (archive.entryCount > limits.maxEntries) fail('too_many_entries');
    for await (const entry of archive.eachEntry()) {
      const name = entry.fileName;
      const folded = name.toLowerCase();
      if (
        (entry.generalPurposeBitFlag & (0x1 | 0x40)) !== 0
      )
        fail('encrypted_or_legacy');
      if (
        (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) ||
        !name ||
        [...name].some((char) => char.charCodeAt(0) < 0x20) ||
        name.includes('\\') ||
        name.startsWith('/') ||
        name.split('/').includes('..') ||
        foldedNames.has(folded)
      )
        fail('corrupt_zip');
      foldedNames.add(folded);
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
      if (!Number.isSafeInteger(declaredTotal) || declaredTotal > limits.maxUnzippedBytes)
        fail('unzipped_too_large');
      entries.push({ name, entry, size, compressedSize, offset });
    }

    const sorted = [...entries].sort((left, right) => left.offset - right.offset);
    for (let index = 0; index < sorted.length; index++) {
      const current = sorted[index]!;
      const end = BigInt(current.offset) + 30n + BigInt(current.entry.fileNameLength) + BigInt(current.compressedSize);
      const nextOffset = sorted[index + 1]?.offset;
      if (end > BigInt(nextOffset ?? bytes.byteLength)) fail('corrupt_zip');
    }
  } catch (error) {
    archive.close();
    if (error instanceof XlsxError) throw error;
    zipFailure(error);
  }

  const byName = new Map(entries.map((entry) => [entry.name.toLowerCase(), entry]));
  let actualTotal = 0;
  return {
    names: Object.freeze(entries.map(({ name }) => name)),
    has: (name) => byName.has(name.toLowerCase()),
    async *read(name: string): AsyncGenerator<Buffer> {
      const indexed = byName.get(name.toLowerCase());
      if (!indexed) fail('invalid_workbook');
      let stream: Readable;
      try {
        stream = await archive.openReadStreamPromise(indexed.entry);
      } catch (error) {
        zipFailure(error);
      }
      let readSize = 0;
      let complete = false;
      try {
        for await (const chunk of stream) {
          readSize += chunk.byteLength;
          actualTotal += chunk.byteLength;
          if (actualTotal > limits.maxUnzippedBytes) {
            stream.destroy();
            fail('unzipped_too_large');
          }
          yield Buffer.from(chunk);
        }
        complete = true;
        if (readSize !== indexed.size) fail('corrupt_zip');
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
