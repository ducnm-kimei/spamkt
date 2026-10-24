// Regression tests for the database import boundary (CLAUDE.md invariant 1, S0-02c): drivers and
// pools only inside apps/api/src/platform/db, which is reached through index.js (withTenant), with
// test-support.js for test files only. Also checks the zca-js ban still applies alongside it.
// Files are virtual: lintText never touches the disk.
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
const RULES = new Set([
  '@typescript-eslint/no-restricted-imports',
  'no-restricted-syntax',
  'spamkt/db-private-modules',
]);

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
  createRequire:
    "import { createRequire } from 'node:module';\nexport const p = createRequire(import.meta.url)('pg');\n",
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

  for (const filePath of ['apps/api/src/platform/db/index.ts', 'apps/api/test/support/db.ts']) {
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

// Specifiers are relative to the importing file, so each case names the file it is linted as.
const privateImports: [kind: string, filePath: string, code: string][] = [
  [
    'internal module through the package name',
    'apps/zalo-gateway/src/session/worker.ts',
    "import { x } from '@spamkt/api/src/platform/db/internal.js';\nexport const y = x;\n",
  ],
  [
    'internal module through the package name, dynamic import',
    'packages/shared/src/index.ts',
    "export const load = () => import('@spamkt/api/src/platform/db/internal.js');\n",
  ],
  [
    'test support through the package name',
    'apps/api/src/modules/chat/chat.service.ts',
    "import { sqlState } from '@spamkt/api/test/support/db.js';\nexport const s = sqlState;\n",
  ],
  [
    'internal module from a module',
    'apps/api/src/modules/chat/chat.service.ts',
    "import { x } from '../../platform/db/internal.js';\nexport const y = x;\n",
  ],
  [
    'internal module from a sibling platform dir',
    'apps/api/src/platform/queue/worker.ts',
    "import { x } from '../db/internal.js';\nexport const y = x;\n",
  ],
  [
    'internal module without extension, re-export',
    'apps/api/src/platform/queue/worker.ts',
    "export * from '../db/internal';\n",
  ],
  [
    'internal module, dynamic import',
    'apps/api/src/platform/queue/worker.ts',
    "export const load = () => import('../db/internal.js');\n",
  ],
  [
    'internal module, require',
    'apps/api/src/platform/queue/worker.ts',
    "export const m = require('../db/internal.js');\n",
  ],
  [
    'computed platform/db path',
    'apps/api/src/platform/queue/worker.ts',
    'const n = "internal";\nexport const load = () => import(`../db/${n}.js`);\n',
  ],
  [
    'import type expression',
    'apps/api/src/platform/queue/worker.ts',
    "export type X = import('../db/internal.js').X;\n",
  ],
  [
    'test support from production',
    'apps/api/src/modules/chat/chat.service.ts',
    "import { sqlState } from '../../../test/support/db.js';\nexport const s = sqlState;\n",
  ],
  [
    'test support from a test/ folder inside src',
    'apps/api/src/modules/x/test/helper.ts',
    "import { sqlState } from '../../../../test/support/db.js';\nexport const s = sqlState;\n",
  ],
];

describe('platform/db private modules and test support', () => {
  it.each(privateImports)('rejects %s (%s)', async (_kind, filePath, code) => {
    const errors = await boundaryErrors(code, filePath);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/apps\/api\/(src\/platform\/db|test\/support)/);
  });

  it.each([
    ['apps/api/src/platform/queue/worker.ts', '../db/index.js'],
    ['apps/api/src/app.module.ts', './platform/db/index.js'],
    ['apps/api/src/modules/chat/chat.service.ts', '../../platform/db/index.js'],
    ['apps/api/test/isolation/tenant.test.ts', '../../src/platform/db/index.js'],
  ])('allows the public index from %s', async (filePath, spec) => {
    const code = `import { withTenant } from '${spec}';\nexport const w = withTenant;\n`;
    expect(await boundaryErrors(code, filePath)).toEqual([]);
  });

  it('does not confuse apps/api/src/db (schema) with platform/db', async () => {
    const code = "import * as s from '../db/schema/index.js';\nexport { s };\n";
    expect(await boundaryErrors(code, 'apps/api/src/platform/config.ts')).toEqual([]);
  });

  it.each([
    ['apps/api/test/isolation/tenant.test.ts', '../support/db.js'],
    ['apps/api/test/db/migration.test.ts', '../support/db.js'],
    ['apps/api/src/modules/chat/chat.service.test.ts', '../../../test/support/db.js'],
  ])('allows test support in test file %s', async (filePath, spec) => {
    const code = `import { sqlState } from '${spec}';\nexport const s = sqlState;\n`;
    expect(await boundaryErrors(code, filePath)).toEqual([]);
  });

  it('lets platform/db import its own modules', async () => {
    const code = "import { x } from './internal.js';\nexport const y = x;\n";
    expect(await boundaryErrors(code, 'apps/api/src/platform/db/index.ts')).toEqual([]);
  });
});

// S1-03c, CLAUDE.md invariant 1 exception 3: withPlatform / withPlatformTenant (spa_platform) only in
// apps/api/src/modules/platform and tests (the dev seed goes through modules/platform); never
// re-exported.
const platformUses: Record<string, (db: string) => string> = {
  'named import': (db) =>
    `import { withPlatform } from '${db}';\nexport const w = () => withPlatform(async () => 1);\n`,
  'aliased import': (db) =>
    `import { withPlatformTenant as t } from '${db}';\nexport const w = (id: string) => t(id, async () => 1);\n`,
  'mixed with withTenant': (db) =>
    `import { withTenant, withPlatform } from '${db}';\nexport const w = [withTenant, withPlatform];\n`,
  'namespace import': (db) =>
    `import * as db from '${db}';\nexport const w = () => db.withPlatform(async () => 1);\n`,
  'dynamic import': (db) => `export const load = () => import('${db}');\n`,
  require: (db) => `export const m = require('${db}');\n`,
  'import type expression': (db) => `export type W = import('${db}').withPlatform;\n`,
};
const platformReexports: Record<string, (db: string) => string> = {
  'named re-export': (db) => `export { withPlatform } from '${db}';\n`,
  'aliased re-export': (db) => `export { withPlatformTenant as p } from '${db}';\n`,
  'export all': (db) => `export * from '${db}';\n`,
};

describe('platform helpers fence', () => {
  const outside: [string, string][] = [
    ['apps/api/src/modules/chat/chat.service.ts', '../../platform/db/index.js'],
    ['apps/api/src/platform/queue/worker.ts', '../db'],
    ['apps/api/src/dev-seed.ts', './platform/db/index.js'],
    ['apps/api/src/seed.ts', './platform/db/index.js'],
    ['apps/zalo-gateway/src/main.ts', '@spamkt/api/src/platform/db/index.js'],
  ];
  const inside: [string, string][] = [
    ['apps/api/src/modules/platform/tenant-bootstrap.ts', '../../platform/db/index.js'],
    ['apps/api/test/db/platform.test.ts', '../../src/platform/db/index.js'],
  ];
  const all = { ...platformUses, ...platformReexports };

  for (const [filePath, db] of outside) {
    it.each(Object.entries(all))(`rejects %s in ${filePath}`, async (_kind, code) => {
      const errors = await boundaryErrors(code(db), filePath);
      expect(errors).toEqual([expect.stringContaining('withPlatform / withPlatformTenant')]);
    });
  }

  for (const [filePath, db] of inside) {
    it.each(Object.entries(platformUses))(`allows %s in ${filePath}`, async (_kind, code) => {
      expect(await boundaryErrors(code(db), filePath)).toEqual([]);
    });
    it.each(Object.entries(platformReexports))(`rejects %s in ${filePath}`, async (_kind, code) => {
      expect(await boundaryErrors(code(db), filePath)).toHaveLength(1);
    });
  }

  // Local re-exports from an allowed file: every form that hands the helper itself on.
  const db = '../../platform/db/index.js';
  it.each([
    ['export { helper }', `import { withPlatform } from '${db}';\nexport { withPlatform };\n`],
    ['aliased', `import { withPlatform as wp } from '${db}';\nexport { wp as run };\n`],
    [
      'export const',
      `import { withPlatformTenant } from '${db}';\nexport const run = withPlatformTenant;\n`,
    ],
    ['namespace binding', `import * as d from '${db}';\nexport { d };\n`],
    ['namespace member', `import * as d from '${db}';\nexport const run = d.withPlatform;\n`],
    ['export default', `import { withPlatform } from '${db}';\nexport default withPlatform;\n`],
  ])('rejects a local re-export (%s) even in modules/platform', async (_kind, code) => {
    const errors = await boundaryErrors(code, 'apps/api/src/modules/platform/tenant-bootstrap.ts');
    expect(errors).toEqual([expect.stringContaining('withPlatform / withPlatformTenant')]);
  });

  it('allows wrapping a helper in a named service function in modules/platform', async () => {
    const code = `import { withPlatform } from '${db}';\nexport const count = () => withPlatform(async () => 1);\nexport async function other() {\n  return withPlatform(async () => 2);\n}\n`;
    const file = 'apps/api/src/modules/platform/tenant-bootstrap.ts';
    expect(await boundaryErrors(code, file)).toEqual([]);
  });

  it.each([
    [
      'withTenant',
      "import { withTenant, type Tx } from '../../platform/db/index.js';\nexport type T = Tx;\nexport const w = withTenant;\n",
    ],
    ['a type from the index', "export type T = import('../../platform/db/index.js').Tx;\n"],
  ])('still allows %s in ordinary production code', async (_kind, code) => {
    expect(await boundaryErrors(code, 'apps/api/src/modules/chat/chat.service.ts')).toEqual([]);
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
