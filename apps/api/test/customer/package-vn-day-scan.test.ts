// S31-07: package code takes "today" as the Vietnam day (CLAUDE.md invariant 10). Fails when the
// package modules compute it from the UTC (or session time zone) date.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const NOW = String.raw`(?:now\(\)|clock_timestamp\(\)|current_timestamp)`;
const PATTERN = new RegExp(
  [
    'CURRENT_DATE',
    String.raw`${NOW}\s*::\s*date`,
    String.raw`CAST\(\s*${NOW}\s+AS\s+date\s*\)`,
    String.raw`toISOString\(\)\s*\.slice\(\s*0\s*,\s*10\s*\)`,
    String.raw`toISOString\(\)\s*\.split\(\s*['"]T['"]\s*\)\s*\[\s*0\s*\]`,
  ].join('|'),
  'gi',
);
const ROOTS = ['apps/api/src/modules/customer/packages', 'apps/api/src/modules/portal/packages'];

/** Matches per repo-relative `.ts` file under `dir`; throws when the directory does not exist. */
function scanRoot(repo: string, dir: string): Record<string, number> {
  const abs = join(repo, dir);
  if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`scan root missing: ${dir}`);
  const counts: Record<string, number> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts'))
        continue;
      const n = readFileSync(path, 'utf8').match(PATTERN)?.length ?? 0;
      if (n) counts[relative(repo, path).split(sep).join('/')] = n;
    }
  };
  walk(abs);
  return counts;
}

const withTempRepo = (fn: (repo: string) => void) => {
  const repo = mkdtempSync(join(tmpdir(), 'package-vn-day-scan-'));
  try {
    fn(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
};

describe('package code never takes the UTC date as today', () => {
  it('the package modules have no match', () => {
    expect(Object.assign({}, ...ROOTS.map((root) => scanRoot(REPO, root)))).toEqual({});
  });

  it('counts each forbidden form and allows the Vietnam-day conversion', () => {
    withTempRepo((repo) => {
      mkdirSync(join(repo, 'src'));
      writeFileSync(
        join(repo, 'src', 'fake.ts'),
        [
          'sql`SELECT CURRENT_DATE`;',
          'sql`SELECT now() :: date`;',
          'new Date().toISOString().slice(0, 10);',
          'sql`SELECT clock_timestamp()::date`;',
          'sql`SELECT current_timestamp::date`;',
          'sql`SELECT CAST(now() AS date)`;',
          'sql`SELECT CAST(clock_timestamp() AS date)`;',
          'sql`SELECT CAST(current_timestamp AS date)`;',
          "new Date().toISOString().split('T')[0];",
          "sql`SELECT (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;",
        ].join('\n'),
      );
      expect(scanRoot(repo, 'src')).toEqual({ 'src/fake.ts': 9 });
    });
  });

  it('a root that does not exist fails the scan instead of passing empty', () => {
    withTempRepo((repo) => {
      expect(() => scanRoot(repo, 'missing')).toThrow(/scan root missing/);
    });
  });
});
