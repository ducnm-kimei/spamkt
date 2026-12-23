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
const PATTERN = /CURRENT_DATE|now\(\)\s*::\s*date|toISOString\(\)\s*\.slice\(\s*0\s*,\s*10\s*\)/gi;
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

  it('counts each of the three forbidden forms', () => {
    withTempRepo((repo) => {
      mkdirSync(join(repo, 'src'));
      writeFileSync(
        join(repo, 'src', 'fake.ts'),
        [
          'sql`SELECT CURRENT_DATE`;',
          'sql`SELECT now() :: date`;',
          'new Date().toISOString().slice(0, 10);',
        ].join('\n'),
      );
      expect(scanRoot(repo, 'src')).toEqual({ 'src/fake.ts': 3 });
    });
  });

  it('a root that does not exist fails the scan instead of passing empty', () => {
    withTempRepo((repo) => {
      expect(() => scanRoot(repo, 'missing')).toThrow(/scan root missing/);
    });
  });
});
