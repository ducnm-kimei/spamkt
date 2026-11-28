import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { XlsxError, XLSX_LIMITS } from '../../src/platform/xlsx/errors.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { writeXlsx, XLSX_WRITE_MAX_ROWS } from '../../src/platform/xlsx/write.js';
import { openXlsxZip } from '../../src/platform/xlsx/zip.js';

const HEADERS = ['Họ tên', 'SĐT', 'Ghi chú'];
type Rows = Iterable<readonly string[]> | AsyncIterable<readonly string[]>;

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const write = (rows: Rows, headers: readonly string[] = HEADERS, sheetName = 'Khách hàng') =>
  writeXlsx({ sheetName, headers, rows });

async function roundTrip(rows: Rows, headers: readonly string[] = HEADERS) {
  return readXlsx(await collect(write(rows, headers)), { headers });
}

/** Writes one value per row in the first column and returns the cells read back. */
async function readBack(values: readonly string[]) {
  const { rows } = await roundTrip(values.map((value) => [value, 'x', 'y']));
  return rows.map((row) => row.cells[0]);
}

const text = (value: string) => ({ text: value, kind: 'text' });

async function part(file: Buffer, name: string): Promise<string> {
  const zip = await openXlsxZip(file);
  const chunks: Buffer[] = [];
  for await (const chunk of zip.read(name)) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function failed(stream: Readable): Promise<XlsxError> {
  const error = await collect(stream).then(
    () => expect.fail('expected the stream to fail'),
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(XlsxError);
  return error as XlsxError;
}

async function until(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !done(); attempt++) await sleep(10);
  expect(done()).toBe(true);
}

/** Rows that do not compress, so the archive grows as fast as they are pulled. */
function* noise(count: number, onPull: () => void): Generator<string[]> {
  for (let index = 0; index < count; index++) {
    onPull();
    yield HEADERS.map(() => randomBytes(500).toString('hex'));
  }
}

const FORMULAS = ['=HYPERLINK("http://x","a")', '+84', '-1', '@x', '\t=1', '\r=1', '\n'] as const;

describe('writeXlsx text-only cells', () => {
  it('reads formula-looking values back as the same text', async () => {
    await expect(readBack(FORMULAS)).resolves.toEqual(FORMULAS.map(text));
  });

  it('writes only styled inline strings, never formulas or values', async () => {
    const file = await collect(write(FORMULAS.map((value) => [value, '', 'y'])));
    const sheet = await part(file, 'xl/worksheets/sheet1.xml');
    expect(sheet).not.toMatch(/<(?:f|v|hyperlink)[\s/>]/u);
    const cells = sheet.match(/<c\s[^>]*>/gu) ?? [];
    expect(cells).toHaveLength((FORMULAS.length + 1) * HEADERS.length);
    for (const cell of cells) {
      expect(cell).toContain('t="inlineStr"');
      expect(cell).toContain('s="1"');
    }
    expect(sheet).toContain('<cols>');
    for (let column = 1; column <= HEADERS.length; column++)
      expect(sheet).toContain(
        `<col min="${column}" max="${column}" width="24" style="1" customWidth="1"/>`,
      );
    const styles = await part(file, 'xl/styles.xml');
    expect(styles).toContain('quotePrefix="1"');
    expect(styles).toContain('numFmtId="49"');
    expect(await part(file, 'xl/workbook.xml')).not.toContain('definedName');
  });

  it('keeps number, date and boolean looking values as text', async () => {
    const values = ['0912345678', '00123', '1990-02-28', 'TRUE'];
    await expect(readBack(values)).resolves.toEqual(values.map(text));
  });

  it('keeps markup, emoji, Vietnamese and surrounding spaces', async () => {
    const values = ['<a&"b">', ']]>', '💆‍♀️ spa', 'Nguyễn Thị Hường', '  hai đầu  '];
    await expect(readBack(values)).resolves.toEqual(values.map(text));
  });

  it('escapes characters XML cannot hold and literal escape sequences', async () => {
    const values = [
      '_x000D_',
      '_x0041',
      '_x0041_x0042_',
      '_x0041\r',
      '_\r',
      '\x0B\x1F\uFFFE\uFFFF',
    ];
    await expect(readBack(values)).resolves.toEqual(values.map(text));
  });

  it('escapes NUL, which the reader then refuses with its position', async () => {
    const file = await collect(write([['a\x00', 'x', 'y']]));
    expect(await part(file, 'xl/worksheets/sheet1.xml')).toContain('a_x0000_');
    await expect(readXlsx(file, { headers: HEADERS })).rejects.toMatchObject({
      reason: 'invalid_character',
      row: 2,
      column: 1,
    });
  });

  it('replaces lone surrogates', async () => {
    await expect(readBack(['a\uD800b\uDC00'])).resolves.toEqual([text('a\uFFFDb\uFFFD')]);
  });

  it('keeps an empty cell in its column', async () => {
    const { rows } = await roundTrip([['a', '', 'c']]);
    expect(rows[0]!.cells).toEqual([text('a'), { text: '', kind: 'empty' }, text('c')]);
  });

  it('writes a header-only template', async () => {
    await expect(roundTrip([])).resolves.toEqual({ rows: [] });
  });

  it('supports 32 columns and a sheet name needing XML escapes', async () => {
    const headers = Array.from({ length: 32 }, (_, index) => `Cột <${index}> & "x"`);
    const file = await collect(write([headers], headers, 'A<&">B'));
    const { rows } = await readXlsx(file, { headers });
    expect(rows[0]!.cells).toEqual(headers.map(text));
    expect(await part(file, 'xl/worksheets/sheet1.xml')).toContain('<c r="AF2" ');
    expect(await part(file, 'xl/workbook.xml')).toContain('name="A&lt;&amp;&quot;&gt;B"');
  });

  it('keeps the order of an async source', async () => {
    async function* source() {
      for (const value of ['một', 'hai', 'ba']) {
        await sleep(1);
        yield [value, 'x', 'y'];
      }
    }
    const { rows } = await roundTrip(source());
    expect(rows.map((row) => row.cells[0]!.text)).toEqual(['một', 'hai', 'ba']);
  });
});

describe('writeXlsx validation', () => {
  it.each([
    ['no headers', []],
    ['a blank header', ['a', '  ']],
    ['duplicate headers', ['a', ' a ']],
    ['duplicate headers after NFC', ['é', 'é']],
    ['33 columns', Array.from({ length: 33 }, (_, index) => `c${index}`)],
    ['an oversized header', ['a'.repeat(XLSX_LIMITS.maxCellChars + 1)]],
    ['a non-string header', [1 as unknown as string]],
  ])('rejects %s at once', (_, headers) => {
    expect(() => write([], headers)).toThrow(
      expect.objectContaining({ name: 'XlsxError', reason: 'invalid_input' }),
    );
  });

  it.each([
    '',
    'a'.repeat(32),
    'a/b',
    'a\\b',
    'a[b',
    'a]b',
    'a:b',
    'a*b',
    'a?b',
    'a\tb',
    "'a",
    "a'",
    'a\uD800',
    'a\uFFFF',
  ])('rejects sheet name %j at once', (sheetName) => {
    expect(() => write([], HEADERS, sheetName)).toThrow(
      expect.objectContaining({ name: 'XlsxError', reason: 'invalid_input' }),
    );
  });

  it('accepts a 31 character sheet name', async () => {
    await expect(collect(write([], HEADERS, 'a'.repeat(31)))).resolves.toBeInstanceOf(Buffer);
  });

  it.each([
    ['a missing cell', ['a', 'b']],
    ['an extra cell', ['a', 'b', 'c', 'd']],
    ['a non-string cell', ['a', 1, 'c']],
    ['a hole', new Array(3)],
    ['a non-array row', 'abc'],
  ])('fails on %s', async (_, bad) => {
    const error = await failed(write([['a', 'b', 'c'], bad as unknown as string[]]));
    expect(error).toMatchObject({ reason: 'invalid_input', row: 3 });
  });

  it('accepts a cell of exactly the maximum length', async () => {
    const value = '_x0041_'.repeat(4_000).padEnd(XLSX_LIMITS.maxCellChars, '&');
    expect(value).toHaveLength(32_767);
    await expect(readBack([value])).resolves.toEqual([text(value)]);
  });

  it('fails on a cell over the maximum length', async () => {
    const error = await failed(write([['a', 'x'.repeat(32_768), 'c']]));
    expect(error).toMatchObject({ reason: 'cell_too_long', row: 2, column: 2 });
  });

  it(`writes ${XLSX_WRITE_MAX_ROWS} rows`, async () => {
    const rows = Array.from({ length: 20_000 }, (_, index) => [`r${index}`, 'x', 'y']);
    const read = await readXlsx(await collect(write(rows)), {
      headers: HEADERS,
      // The header row is one more `<row>` element than the data rows.
      limits: { maxRows: 20_000, maxRowElements: 20_001 },
    });
    expect(XLSX_WRITE_MAX_ROWS).toBe(20_000);
    expect(read.rows).toHaveLength(20_000);
    expect(read.rows.at(-1)).toEqual({
      rowNumber: 20_001,
      cells: ['r19999', 'x', 'y'].map(text),
    });
  }, 30_000);

  it('fails on one row too many', async () => {
    const rows = Array.from({ length: 20_001 }, () => ['a', 'b', 'c']);
    await expect(failed(write(rows))).resolves.toMatchObject({ reason: 'too_many_rows' });
  }, 30_000);
});

describe('writeXlsx streaming', () => {
  it('stops pulling rows while nobody reads', async () => {
    let pulled = 0;
    const stream = write(noise(20_000, () => pulled++));
    await sleep(300);
    expect(pulled).toBeGreaterThan(0);
    expect(pulled).toBeLessThan(20_000);
    const settled = pulled;
    await sleep(100);
    expect(pulled).toBe(settled);
    stream.destroy();
  });

  it('closes the row source when the consumer gives up', async () => {
    let pulled = 0;
    let closed = false;
    function* source() {
      try {
        yield* noise(20_000, () => pulled++);
      } finally {
        closed = true;
      }
    }
    const stream = write(source());
    stream.resume();
    // The first bytes are the static parts: wait until the rows are being read.
    await until(() => pulled > 0);
    stream.destroy();
    await until(() => closed);
    expect(pulled).toBeLessThan(20_000);
  });

  it.each([
    ['sync', false],
    ['async', true],
  ])('hides the cause when the %s row source throws', async (_, isAsync) => {
    const canary = 'Nguyễn Mồi 0912345678';
    const boom = () => new Error(`db failed for ${canary}`, { cause: canary });
    function* sync() {
      yield ['a', 'b', 'c'];
      throw boom();
    }
    async function* later() {
      await sleep(1);
      yield* sync();
    }
    const uncaught: unknown[] = [];
    const listen = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', listen);
    try {
      const error = await failed(write(isAsync ? later() : sync()));
      expect(error.reason).toBe('write_failed');
      expect(error.cause).toBeUndefined();
      const dump = [inspect(error, { depth: 10 }), error.stack, JSON.stringify(error)].join('\n');
      expect(dump).not.toContain('Nguyễn Mồi');
      expect(dump).not.toContain('0912345678');
      await sleep(20);
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', listen);
    }
  });
});
