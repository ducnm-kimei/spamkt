// S3-20g (D4, CLAUDE.md invariant 7): every logger of the @spamkt/api suites is teed to
// TEST_LOG_DIR (test/setup/log-tee.ts) and make test scans those files with
// test/support/log-scan.mjs for full phone numbers and skin/health data. Here: the scanner's rules
// (table), that it never prints a matched value, its exit codes (2 when there is nothing to scan,
// so an unwrapped run cannot pass), and the negative proof of R-3: a production logger factory
// (createIngestLogger) writes into the tee file, at debug, while its own destination still gets
// only the lines of its level.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clinicalProfileWriteSchema, customerClinicalSchema } from '@spamkt/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createIngestLogger } from '../src/modules/channel/inbound/core-consumer.js';

type Rule = 'phone' | 'clinical-marker' | 'clinical-key';
interface ScanModule {
  CLINICAL_KEYS: readonly string[];
  scanLine(line: string): Rule[];
  scanDir(dir: string): Promise<{
    files: number;
    lines: number;
    findings: { file: string; line: number; rule: Rule }[];
  }>;
}

const SCRIPT = fileURLToPath(new URL('./support/log-scan.mjs', import.meta.url));
// A computed specifier: the scanner is plain Node ESM without type declarations.
const scanner = (await import(SCRIPT)) as ScanModule;

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'log-scan-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const run = (dir: string) => {
  const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const withFile = (name: string) => {
  const dir = tempDir();
  writeFileSync(join(dir, name), 'x\n');
  return dir;
};
const line = (fields: Record<string, unknown>) =>
  JSON.stringify({ level: 'info', time: '2026-11-14T03:04:05.678Z', service: 'api', ...fields });

describe('scanLine', () => {
  it.each([
    ['national mobile', '0912345678'],
    ['84 prefix', '84912345678'],
    ['+84 prefix', '+84912345678'],
    ['inside a JSON string', '"x":"0912345678"'],
    ['between non-digits', 'a 0387654321,'],
    ['3x prefix', '0387654321'],
    ['5x prefix', '0567654321'],
    ['7x prefix', '0767654321'],
    ['8x prefix', '0867654321'],
    ['9x prefix', '0967654321'],
    ['inside a whole log line', line({ code: 'X', note: 'call +84987654321 now' })],
  ])('finds a full phone: %s', (_name, text) => {
    expect(scanner.scanLine(text)).toEqual(['phone']);
  });

  it.each([
    ['masked 09xx xxx 123', '09xx xxx 123'],
    ['masked 0912 *** 678', '0912 *** 678'],
    ['12 digits', '091234567890'],
    ['11 digits starting 0', '09123456789'],
    ['a UUID with a 10-digit run', '01234567-89ab-7cde-8f01-b0912345678c'],
    ['an ISO time', '2026-11-14T03:04:05.678Z'],
    ['epoch ms', '1763089445678'],
    ['+84 with 8 digits after the prefix', '+8490123456'],
    ['84 with 8 digits after the prefix', '"x":"8490123456"'],
    ['a not-mobile prefix (02x landline)', '0212345678'],
    ['9 digits without a prefix', '912345678'],
    ['a clean log line', line({ requestId: '0190f0e1-aaaa-7bbb-8ccc-0123456789ab', count: 3 })],
  ])('finds nothing: %s', (_name, text) => {
    expect(scanner.scanLine(text)).toEqual([]);
  });

  it.each([
    ['LEAK-SKIN-', 'x LEAK-SKIN-a1b2c3 y'],
    ['LEAK-NOTE-', '"v":"LEAK-NOTE-a1b2c3"'],
    ['CLIN- + upper case', 'CLIN-ALLERGY-t1'],
    ['CLIN-NOTE-', '"v":"CLIN-NOTE-p1"'],
  ])('finds a clinical marker: %s', (_name, text) => {
    expect(scanner.scanLine(text)).toEqual(['clinical-marker']);
  });

  it.each([
    ['clin- lower case', 'clin-allergy'],
    ['CLIN- then lower case', 'CLIN-x'],
    ['CLINICAL_ code', 'CLINICAL_TEXT_MAX'],
    ['LEAK-OTHER-', 'LEAK-OTHER-1'],
  ])('no clinical marker: %s', (_name, text) => {
    expect(scanner.scanLine(text)).toEqual([]);
  });

  it.each(['skinCondition', 'allergies', 'contraindications', 'body'])(
    'finds the clinical JSON key %s',
    (key) => {
      expect(scanner.scanLine(line({ [key]: 'x' }))).toEqual(['clinical-key']);
      expect(scanner.scanLine(`{"${key}" : null}`)).toEqual(['clinical-key']);
    },
  );

  it('does not take a clinical key word in a value for a key', () => {
    expect(scanner.scanLine(line({ code: 'allergies' }))).toEqual([]);
  });

  it('reports each rule once per line, in a fixed order', () => {
    const text = line({ skinCondition: 'LEAK-SKIN-1 0912345678 0987654321' });
    expect(scanner.scanLine(text)).toEqual(['phone', 'clinical-marker', 'clinical-key']);
  });
});

// The keys of the clinical answers (customerClinicalSchema, nested) and of the profile write answer
// that carry no skin/health content, each with why. Every other key is a clinical-key.
const NON_CONTENT: Record<string, string> = {
  id: 'an id',
  customerId: 'an id',
  branchId: 'an id',
  version: 'an optimistic-lock version number',
  updatedAt: 'an instant',
  createdAt: 'an instant',
  recordedAt: 'an instant',
  takenOn: 'a date',
  notesNextCursor: 'an opaque page cursor',
  consent: 'the consent record (status, version label, method): metadata, not skin/health data',
  status: 'a consent status label',
  textVersion: 'a consent text version label',
  method: 'a consent method label',
  kind: 'a note or photo kind label',
  mimeType: 'an image type',
  sizeBytes: 'a byte count',
  recordedBy: 'a staff reference (id, masked name)',
  updatedBy: 'a staff reference (id, masked name)',
  author: 'a staff reference (id, masked name)',
  uploadedBy: 'a staff reference (id, masked name)',
  name: 'a staff name (phone-masked), not clinical',
};

interface Def {
  type: string;
  shape?: Record<string, unknown>;
  innerType?: unknown;
  element?: unknown;
  in?: unknown;
}
/** Every object key reachable in a zod schema (objects, nullable/optional, arrays, pipes). */
function schemaKeys(schema: unknown, into = new Set<string>()): Set<string> {
  const def = (schema as { _zod: { def: Def } })._zod.def;
  if (def.type === 'object') {
    for (const [key, child] of Object.entries(def.shape ?? {})) {
      into.add(key);
      schemaKeys(child, into);
    }
  } else if (def.type === 'nullable' || def.type === 'optional') schemaKeys(def.innerType, into);
  else if (def.type === 'array') schemaKeys(def.element, into);
  else if (def.type === 'pipe') schemaKeys(def.in, into);
  return into;
}

describe('CLINICAL_KEYS', () => {
  it('is every key of the clinical answers except the listed non-content ones', () => {
    const keys = schemaKeys(customerClinicalSchema, schemaKeys(clinicalProfileWriteSchema));
    for (const key of Object.keys(NON_CONTENT)) expect(keys).toContain(key);
    const content = [...keys].filter((k) => !Object.hasOwn(NON_CONTENT, k)).sort();
    expect([...scanner.CLINICAL_KEYS].sort()).toEqual(content);
    // The skin/health text fields themselves are among them.
    expect(content).toEqual(
      expect.arrayContaining(['skinCondition', 'allergies', 'contraindications', 'body']),
    );
  });
});

describe('scanDir and the CLI', () => {
  const PHONE = '0912345678';

  it('reports file:line and rule only, never the matched value', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'a.ndjson'),
      [line({ count: 1 }), line({ note: PHONE }), line({ skinCondition: 'x' })].join('\n') + '\n',
    );
    writeFileSync(join(dir, 'b.ndjson'), `${line({ note: 'LEAK-NOTE-zz' })}\n`);
    writeFileSync(join(dir, 'c.txt'), `${PHONE}\n`); // not a log file: not read

    const result = await scanner.scanDir(dir);
    expect(result).toEqual({
      files: 2,
      lines: 4,
      findings: [
        { file: 'a.ndjson', line: 2, rule: 'phone' },
        { file: 'a.ndjson', line: 3, rule: 'clinical-key' },
        { file: 'b.ndjson', line: 1, rule: 'clinical-marker' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('912345678');

    const r = run(dir);
    expect(r.code).toBe(1);
    expect(r.out.trim().split('\n')).toEqual([
      'a.ndjson:2 phone',
      'a.ndjson:3 clinical-key',
      'b.ndjson:1 clinical-marker',
      'log-scan: 2 files, 4 lines, 3 findings',
    ]);
    for (const text of [r.out, r.err]) {
      expect(text).not.toContain('912345678');
      expect(text).not.toContain('LEAK-NOTE-zz');
    }
  });

  it('exits 0 on clean logs and prints the summary', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'a.ndjson'), `${line({ count: 1 })}\n${line({ count: 2 })}\n`);
    const r = run(dir);
    expect(r).toMatchObject({ code: 0, out: 'log-scan: 1 files, 2 lines, 0 findings\n' });
  });

  it.each([
    ['an empty directory', () => tempDir()],
    ['a directory without .ndjson files', () => withFile('a.log')],
    ['a missing directory', () => join(tempDir(), 'missing')],
  ])('exits 2 on %s (nothing was teed)', (_name, make) => {
    const r = run(make());
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
  });
});

describe('log tee (test/setup/log-tee.ts) over a production logger factory', () => {
  const ORIGINAL = process.env.TEST_LOG_DIR;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.TEST_LOG_DIR;
    else process.env.TEST_LOG_DIR = ORIGINAL;
  });
  const canary = () =>
    `CANARY_${Array.from(randomBytes(12), (b) => String.fromCharCode(65 + (b % 26))).join('')}`;
  const sink = () => {
    const lines: string[] = [];
    return { lines, write: (l: string) => void lines.push(l) };
  };
  const teeFile = (dir: string) => {
    const testPath = expect.getState().testPath ?? 'unknown';
    const hash = createHash('sha1').update(testPath).digest('hex').slice(0, 12);
    return join(dir, `${process.pid}-${hash}.ndjson`);
  };

  it('tees every line at debug, and the destination still gets only its level', () => {
    const dir = tempDir();
    process.env.TEST_LOG_DIR = dir;
    const [low, high] = [canary(), canary()];
    const dest = sink();
    const logger = createIngestLogger('warn', dest);
    logger.debug('ingest.dead_letters', { code: low });
    logger.warn('ingest.dead_letters', { code: high });

    const file = teeFile(dir);
    expect(readdirSync(dir)).toEqual([file.slice(dir.length + 1)]);
    const teed = readFileSync(file, 'utf8');
    expect(teed).toContain(low);
    expect(teed).toContain(high);
    expect(dest.lines.join('')).toContain(high);
    expect(dest.lines.join('')).not.toContain(low);
    expect(dest.lines.map((l) => JSON.parse(l) as { level: string }).map((l) => l.level)).toEqual([
      'warn',
    ]);
  });

  it('writes nothing to any file when TEST_LOG_DIR is not set', () => {
    delete process.env.TEST_LOG_DIR;
    const mark = canary();
    const dest = sink();
    createIngestLogger('info', dest).info('ingest.dead_letters', { code: mark });
    expect(dest.lines.join('')).toContain(mark);
    if (ORIGINAL !== undefined && existsSync(ORIGINAL)) {
      for (const name of readdirSync(ORIGINAL).filter((n) => n.startsWith(`${process.pid}-`)))
        expect(readFileSync(join(ORIGINAL, name), 'utf8')).not.toContain(mark);
    }
  });

  it('a teed file with a fake phone is reported as file:line phone', async () => {
    const dir = tempDir();
    process.env.TEST_LOG_DIR = dir;
    createIngestLogger('info', sink()).info('ingest.dead_letters', { code: canary() });
    const name = teeFile(dir).slice(dir.length + 1);
    writeFileSync(join(dir, name), `${line({ x: '+84912345678' })}\n`, { flag: 'a' });
    const result = await scanner.scanDir(dir);
    expect(result).toEqual({
      files: 1,
      lines: 2,
      findings: [{ file: name, line: 2, rule: 'phone' }],
    });
  });
});
