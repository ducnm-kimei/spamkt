// Regression tests for the database import boundary (CLAUDE.md invariant 1, S0-02c): drivers and
// pools only inside apps/api/src/platform/db, which is reached through index.js (withTenant), with
// test-support.js for test files only. Also checks the zca-js ban still applies alongside it.
// Files are virtual: lintText never touches the disk.
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
const RULES = new Set(['@typescript-eslint/no-restricted-imports', 'no-restricted-syntax']);

async function boundaryErrors(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  const messages = result?.messages ?? [];
  expect(messages.filter((m) => m.fatal)).toEqual([]);
  return messages.filter((m) => m.ruleId && RULES.has(m.ruleId)).map((m) => m.message);
}

const driverImports: Record<string, string> = {
  'pg default import': "import pg from 'pg';\nexport const p = pg;\n",
  'pg named import': "import { Pool } from 'pg';\nexport const p = new Pool();\n",
  'pg subpath': "import x from 'pg/lib/client.js';\nexport const y = x;\n",
  'pg-pool': "import Pool from 'pg-pool';\nexport const p = Pool;\n",
  'postgres-js': "import postgres from 'postgres';\nexport const p = postgres;\n",
  'drizzle node-postgres':
    "import { drizzle } from 'drizzle-orm/node-postgres';\nexport const d = drizzle;\n",
  'drizzle postgres-js':
    "import { drizzle } from 'drizzle-orm/postgres-js';\nexport const d = drizzle;\n",
  'drizzle driver subpath':
    "import { migrate } from 'drizzle-orm/node-postgres/migrator';\nexport const m = migrate;\n",
  're-export all': "export * from 'pg';\n",
  're-export named': "export { drizzle } from 'drizzle-orm/node-postgres';\n",
  'dynamic import': "export const load = () => import('pg');\n",
  'dynamic import, template literal':
    'export const load = () => import(`drizzle-orm/node-postgres`);\n',
  require: "export const p = require('pg');\n",
  'require, template literal': 'export const p = require(`pg-pool`);\n',
};

// TypeScript-only syntax, checked in .ts files.
const driverTsImports: Record<string, string> = {
  'type-only import': "import type { PoolClient } from 'pg';\nexport type C = PoolClient;\n",
  'import equals require': "import pg = require('pg');\nexport const p = pg;\n",
  'import type expression': "export type P = import('pg').Pool;\n",
};

const casesFor = (filePath: string) =>
  Object.entries(
    filePath.endsWith('.ts') ? { ...driverImports, ...driverTsImports } : driverImports,
  );

const outsideDb = [
  'apps/api/src/modules/chat/chat.repository.ts',
  'apps/api/src/main.ts',
  'apps/api/src/platform/queue/worker.ts',
  'apps/api/test/isolation/tenant.test.ts',
  'apps/zalo-gateway/src/session/worker.ts',
  'packages/shared/src/index.ts',
  'scripts/tool.mjs',
];

describe('database driver boundary', () => {
  for (const filePath of outsideDb) {
    for (const [kind, code] of casesFor(filePath)) {
      it(`rejects ${kind} in ${filePath}`, async () => {
        const errors = await boundaryErrors(code, filePath);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('apps/api/src/platform/db');
      });
    }
  }

  for (const filePath of [
    'apps/api/src/platform/db/index.ts',
    'apps/api/src/platform/db/test-support.ts',
  ]) {
    for (const [kind, code] of casesFor(filePath)) {
      it(`allows ${kind} in ${filePath}`, async () => {
        expect(await boundaryErrors(code, filePath)).toEqual([]);
      });
    }
  }

  it.each([
    ['query builders', "import { eq, sql } from 'drizzle-orm';\nexport { eq, sql };\n"],
    [
      'schema builders',
      "import { pgTable } from 'drizzle-orm/pg-core';\nexport const t = pgTable;\n",
    ],
    [
      'look-alike packages',
      "import f from 'pg-format';\nimport g from 'pgvector';\nexport { f, g };\n",
    ],
    [
      'withTenant',
      "import { withTenant, type Tx } from './platform/db/index.js';\nexport type T = Tx;\nexport const w = withTenant;\n",
    ],
  ])('allows %s in production code', async (_kind, code) => {
    expect(await boundaryErrors(code, 'apps/api/src/app.module.ts')).toEqual([]);
  });

  it('allows drizzle-kit in the migration tooling config', async () => {
    const code = "import { defineConfig } from 'drizzle-kit';\nexport default defineConfig({});\n";
    expect(await boundaryErrors(code, 'apps/api/drizzle.config.ts')).toEqual([]);
  });

  it('applies to files that are actually linted', async () => {
    expect(await eslint.isPathIgnored('apps/api/src/app.module.ts')).toBe(false);
    expect(await eslint.isPathIgnored('apps/api/test/isolation/tenant.test.ts')).toBe(false);
  });
});

const privateImports: Record<string, string> = {
  'test-support':
    "import { sqlState } from '../platform/db/test-support.js';\nexport const s = sqlState;\n",
  'test-support without extension': "export * from '../platform/db/test-support';\n",
  'test-support, dynamic import':
    "export const load = () => import('../platform/db/test-support.js');\n",
  'another platform/db module':
    "import { x } from '../platform/db/pool.js';\nexport const y = x;\n",
  'internal runInTenant':
    "import { runInTenant } from '../platform/db/index.js';\nexport const r = runInTenant;\n",
  'internal runInTenant re-export': "export { runInTenant } from '../platform/db/index.js';\n",
};

describe('platform/db private modules', () => {
  for (const [kind, code] of Object.entries(privateImports)) {
    it(`rejects ${kind} in production code`, async () => {
      const errors = await boundaryErrors(code, 'apps/api/src/modules/chat/chat.service.ts');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/platform\/db|runInTenant/);
    });
  }

  it.each([
    'apps/api/test/isolation/tenant.test.ts',
    'apps/api/src/modules/chat/chat.service.test.ts',
  ])('allows test-support in test file %s', async (filePath) => {
    const code =
      "import { sqlState } from '../../src/platform/db/test-support.js';\nexport const s = sqlState;\n";
    expect(await boundaryErrors(code, filePath)).toEqual([]);
  });

  it('still rejects runInTenant in test files', async () => {
    const code =
      "import { runInTenant } from '../../src/platform/db/index.js';\nexport const r = runInTenant;\n";
    expect(await boundaryErrors(code, 'apps/api/test/isolation/tenant.test.ts')).toHaveLength(1);
  });

  it('allows platform/db to import its own modules', async () => {
    const code = "import { runInTenant } from './index.js';\nexport const r = runInTenant;\n";
    expect(await boundaryErrors(code, 'apps/api/src/platform/db/test-support.ts')).toEqual([]);
  });
});

describe('zca-js ban is preserved next to the database boundary', () => {
  const zca = "import { Zalo } from 'zca-js';\nexport const z = Zalo;\n";

  it.each([
    'apps/api/src/main.ts',
    'apps/api/test/isolation/tenant.test.ts',
    'apps/api/src/platform/db/index.ts',
  ])('rejects zca-js in %s', async (filePath) => {
    expect(await boundaryErrors(zca, filePath)).toEqual([
      expect.stringContaining('apps/zalo-gateway'),
    ]);
  });

  it('reports both bans in one file', async () => {
    const code =
      "import { Zalo } from 'zca-js';\nimport pg from 'pg';\nexport { Zalo, pg };\nexport const l = () => import('zca-js');\n";
    expect(await boundaryErrors(code, 'apps/api/src/main.ts')).toHaveLength(3);
  });

  it('keeps zca-js allowed in the gateway', async () => {
    expect(await boundaryErrors(zca, 'apps/zalo-gateway/src/session/worker.ts')).toEqual([]);
  });
});
