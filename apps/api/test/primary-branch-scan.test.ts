// S15-12d (A7; S15-07 dropped `customers.primary_branch_id`, migration 0100): production code must
// not gain a new reference to the removed primary branch ("cơ sở chính"). Every match left today is
// listed in ALLOWED with its reason; a new match, or a changed count, fails this test.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const PATTERN = /primary[_ ]?branch|cơ sở chính|co_so_chinh/gi;
const SKIP_DIRS = new Set(['node_modules', '.next', 'test', 'tests', 'e2e']);

interface Root {
  dir: string;
  skipDirs?: readonly string[];
  skipFiles?: readonly string[];
}
const ROOTS: readonly Root[] = [
  { dir: 'apps/api/src' },
  { dir: 'apps/zalo-gateway/src' },
  { dir: 'apps/web', skipFiles: ['apps/web/lib/api/schema.d.ts'] },
  { dir: 'apps/customer-web' },
  { dir: 'packages/shared/src', skipDirs: ['testing'] },
];

/** Matches per repo-relative file under `root`; throws when the root does not exist. */
function scanRoot(repo: string, root: Root): Record<string, number> {
  const abs = join(repo, root.dir);
  if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`scan root missing: ${root.dir}`);
  const skipDirs = new Set([...SKIP_DIRS, ...(root.skipDirs ?? [])]);
  const counts: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(repo, path).split(sep).join('/');
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(path);
        continue;
      }
      if (!entry.isFile() || /\.test\./.test(entry.name) || root.skipFiles?.includes(rel)) continue;
      const n = readFileSync(path, 'utf8').match(PATTERN)?.length ?? 0;
      if (n) counts[rel] = n;
    }
  };
  walk(abs);
  return counts;
}

// The S15-20 entries are the customer import template's branch column; renaming it is the owner's
// follow-up, so they stay until then.
const ALLOWED: Record<string, number> = {
  'apps/api/src/db/schema/index.ts': 1, // comment: the column was dropped
  'apps/api/src/modules/audit/audit-entry.ts': 1, // legacy audit rows keep `primaryBranchId`
  'apps/api/src/modules/booking/appointment.repository.ts': 1, // comment
  'apps/api/src/modules/campaign/campaign-eligibility.repository.ts': 1, // comment
  'apps/api/src/modules/chat/inbound/thread.repository.ts': 1, // comment
  'apps/api/src/modules/customer/customer-write.repository.ts': 1, // comment
  'apps/api/src/modules/customer/import/import-rows.ts': 2, // import template column, S15-20
  'apps/api/src/modules/customer/import/import.controller.ts': 1, // import template, S15-20
  'apps/web/messages/vi.json': 1, // `branch_required` of the import, S15-20
  'packages/shared/src/customers.ts': 2, // import template header + comment, S15-20
  'packages/shared/src/inbox.ts': 1, // comment: the field was removed
};

describe('no new reference to the removed primary branch', () => {
  it('production code matches only the allowed list', () => {
    const counts = Object.assign({}, ...ROOTS.map((root) => scanRoot(REPO, root))) as Record<
      string,
      number
    >;
    expect(counts).toEqual(ALLOWED);
  });

  it('a root that does not exist fails the scan instead of passing empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'primary-branch-scan-'));
    try {
      expect(() => scanRoot(dir, { dir: 'apps/missing/src' })).toThrow(/scan root missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
