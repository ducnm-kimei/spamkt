// Regression tests for the logging boundary (CLAUDE.md invariant 7, owner's option (b) on #37):
// the pino family only inside packages/logger; no console (global or module) and no
// process.stdout / stderr writes in app or package source (packages/logger and tests excepted),
// with a next-line disable directive as the only exemption. Files are virtual: lintText never
// touches the disk.
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

async function errors(code: string, filePath: string, rules: string[]): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  const messages = result?.messages ?? [];
  // A parse error would hide the rule under test; fail loudly instead.
  expect(messages.filter((m) => m.fatal)).toEqual([]);
  return messages.filter((m) => m.ruleId && rules.includes(m.ruleId)).map((m) => m.message);
}
const IMPORT_RULES = ['@typescript-eslint/no-restricted-imports', 'no-restricted-syntax'];
const importErrors = (code: string, filePath: string) => errors(code, filePath, IMPORT_RULES);
const consoleErrors = (code: string, filePath: string) => errors(code, filePath, ['no-console']);
const writeErrors = (code: string, filePath: string) =>
  errors(code, filePath, ['output/no-process-write']);
const moduleErrors = (code: string, filePath: string) =>
  errors(code, filePath, ['output/no-console-module']);
/** Source files under the console / raw-write rules, and files they leave alone. */
const SOURCE = [
  'apps/api/src/modules/chat/chat.service.ts',
  'apps/zalo-gateway/src/session/worker.ts',
  'apps/web/app/page.tsx',
  'apps/web/tooling/check-tokens.mjs', // the make web-check CLI: next-line directives only
  'apps/api/src/platform/db/index.ts', // the pool 'error' line goes through the logger
  'packages/shared/src/index.ts',
  'packages/newpkg/src/x.cts', // any new package is covered by default
];
const EXEMPT = [
  'packages/logger/src/index.ts',
  'scripts/tool.mjs',
  'apps/api/test/e2e/health.e2e.test.ts',
  ...['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map(
    (ext) => `apps/api/src/x.test.${ext}`,
  ),
  'packages/shared/src/x.spec.cjs',
];
const CREATE_REQUIRE = "import { createRequire } from 'node:module';\n";
const required = (name: string, quote = "'") =>
  `${CREATE_REQUIRE}export const m = createRequire(import.meta.url)(${quote}${name}${quote});\n`;

const pinoImports: Record<string, string> = {
  'static import': "import { pino } from 'pino';\nexport const p = pino;\n",
  'default import': "import pino from 'pino';\nexport const p = pino;\n",
  'type-only import': "import type { Logger } from 'pino';\nexport type L = Logger;\n",
  'subpath import': "import x from 'pino/file';\nexport const y = x;\n",
  'sonic-boom': "import SonicBoom from 'sonic-boom';\nexport const s = SonicBoom;\n",
  're-export': "export * from 'pino';\n",
  'dynamic import': "export const load = () => import('pino');\n",
  require: "export const p = require('pino');\n",
  'require, template literal': 'export const p = require(`pino`);\n',
  'dynamic import, template literal': 'export const load = () => import(`pino`);\n',
  createRequire: required('pino'),
  'createRequire, template literal': required('pino', '`'),
  'import x = require()': "import p = require('pino');\nexport const q = p;\n",
  'import type expression': "export type L = import('pino').Logger;\n",
  'pino-http': "import pinoHttp from 'pino-http';\nexport const h = pinoHttp;\n",
  'pino-pretty': "export const load = () => import('pino-pretty');\n",
  'pino-std-serializers subpath': "export * from 'pino-std-serializers/index.js';\n",
  'nestjs-pino': "import { LoggerModule } from 'nestjs-pino';\nexport const m = LoggerModule;\n",
  'thread-stream': "export const t = require('thread-stream');\n",
  'sonic-boom via createRequire': required('sonic-boom'),
};

describe('pino import boundary', () => {
  for (const filePath of [
    'apps/api/src/platform/logging/logger.ts',
    'apps/api/src/main.ts',
    'apps/api/src/platform/db/index.ts', // the pool 'error' line goes through the logger
    'apps/zalo-gateway/src/session/worker.ts',
    'apps/api/src/platform/db/pool.ts',
    'packages/shared/src/index.ts',
  ]) {
    for (const [kind, code] of Object.entries(pinoImports)) {
      it(`rejects ${kind} in ${filePath}`, async () => {
        const found = await importErrors(code, filePath);
        expect(found).toHaveLength(1);
        expect(found[0]).toContain('packages/logger');
      });
    }
  }

  it('allows pino in packages/logger, keeping the zca-js and driver bans there', async () => {
    expect(
      await importErrors(pinoImports['static import']!, 'packages/logger/src/index.ts'),
    ).toEqual([]);
    const zca = await importErrors("export * from 'zca-js';\n", 'packages/logger/src/index.ts');
    expect(zca).toHaveLength(1);
    const pg = await importErrors("export * from 'pg';\n", 'packages/logger/src/index.ts');
    expect(pg).toHaveLength(1);
  });

  it('keeps the other bans next to it', async () => {
    const code = "import 'pino';\nimport 'zca-js';\nimport 'pg';\n";
    expect(await importErrors(code, 'apps/api/src/main.ts')).toHaveLength(3);
    expect(await importErrors(code, 'apps/zalo-gateway/src/main.ts')).toHaveLength(2);
    expect(await importErrors(code, 'apps/api/src/platform/db/pool.ts')).toHaveLength(2);
  });

  it('does not flag look-alike packages', async () => {
    const code =
      "import a from '@scope/pino';\nimport b from 'pinot';\nimport c from 'my-pino';\nexport { a, b, c };\n";
    expect(await importErrors(code, 'apps/api/src/main.ts')).toEqual([]);
  });

  it('covers createRequire for zca-js and the DB driver too', async () => {
    expect(await importErrors(required('zca-js'), 'apps/api/src/main.ts')).toEqual([
      expect.stringContaining('apps/zalo-gateway'),
    ]);
    expect(await importErrors(required('pg', '`'), 'apps/api/src/main.ts')).toEqual([
      expect.stringContaining('apps/api/src/platform/db'),
    ]);
  });
});

describe('no console in app source', () => {
  const calls = ['console.log("x");\n', 'console.error(new Error("x"));\n', 'console.warn("x");\n'];

  for (const filePath of SOURCE) {
    it(`rejects console in ${filePath}`, async () => {
      expect(await consoleErrors(calls[0]!, filePath)).toHaveLength(1);
      expect(await consoleErrors(calls[1]!, filePath)).toHaveLength(1);
      expect(await consoleErrors(calls[2]!, filePath)).toHaveLength(1);
    });
  }

  it.each(EXEMPT)('allows console in %s', async (filePath) => {
    expect(await consoleErrors(calls[0]!, filePath)).toEqual([]);
  });
});

describe('no console module in app source', () => {
  const imports = [
    "import c from 'node:console';\nc.log('x');\n",
    "import { Console } from 'console';\nexport const c = new Console(process.stdout);\n",
    "export * from 'node:console';\n",
    "export { log } from 'console';\n",
    "export const c = require('node:console');\n",
    "export const load = () => import('console');\n",
    'export const load = () => import(`node:console`);\n',
    `${CREATE_REQUIRE}export const c = createRequire(import.meta.url)('console');\n`,
    "import c = require('console');\nexport const d = c;\n",
    "export type C = import('node:console').Console;\n",
  ];

  for (const filePath of SOURCE) {
    it(`rejects the console module in ${filePath}`, async () => {
      const ts = filePath.endsWith('ts') || filePath.endsWith('tsx');
      for (const code of ts ? imports : imports.slice(0, 8)) {
        expect(await moduleErrors(code, filePath)).toEqual([
          expect.stringContaining('console module'),
        ]);
      }
    });
  }

  it.each(EXEMPT)('allows the console module in %s', async (filePath) => {
    expect(await moduleErrors(imports[0]!, filePath)).toEqual([]);
  });

  it('does not flag look-alike modules', async () => {
    const code = "import a from 'console-stamp';\nimport b from '@x/console';\nexport { a, b };\n";
    expect(await moduleErrors(code, 'apps/api/src/main.ts')).toEqual([]);
  });
});

describe('no process.stdout / stderr writes in app source', () => {
  const writes = [
    "process.stdout.write('x');\n",
    "process.stderr.write(JSON.stringify({ phone: '0901234567' }));\n",
    "process['stdout'].write('x');\n",
    "process.stderr['write']('x');\n",
    'export const w = process.stdout.write.bind(process.stdout);\n',
    "process.stdout.end('x');\n",
  ];

  for (const filePath of [...SOURCE, 'apps/zalo-gateway/src/main.ts']) {
    it(`rejects raw writes in ${filePath}`, async () => {
      for (const code of writes) expect(await writeErrors(code, filePath)).toHaveLength(1);
    });
  }

  it.each(EXEMPT)('allows raw writes in %s', async (filePath) => {
    expect(await writeErrors(writes[0]!, filePath)).toEqual([]);
  });

  it('does not flag other write calls or passing the stream', async () => {
    const code =
      "export const a = (s: { write(x: string): void }) => s.write('x');\nexport const b = process.stderr;\n";
    expect(await writeErrors(code, 'apps/api/src/main.ts')).toEqual([]);
  });
});

describe('next-line disable directives', () => {
  const file = 'apps/api/src/platform/db/index.ts';
  const directive = (rule: string) => `// eslint-disable-next-line ${rule} -- reason\n`;

  it('exempts exactly the next line', async () => {
    const write = "process.stderr.write('x');\n";
    const code = `${directive('output/no-process-write')}${write}${write}`;
    expect(await writeErrors(code, file)).toHaveLength(1);
    const logged = `${directive('no-console')}console.log('a');\nconsole.log('b');\n`;
    expect(await consoleErrors(logged, file)).toHaveLength(1);
  });

  it('fails lint on a stale directive', async () => {
    const code = `${directive('output/no-process-write')}export const a = 1;\n`;
    const [result] = await eslint.lintText(code, { filePath: file });
    expect(result?.messages).toEqual([
      expect.objectContaining({
        severity: 2,
        message: expect.stringContaining('Unused eslint-disable') as unknown,
      }),
    ]);
  });
});
