// Regression tests for the logging boundary (CLAUDE.md invariant 7, owner's option (b) on #37):
// pino only inside packages/logger, and no console in app source (tests excepted). Files are
// virtual: lintText never touches the disk.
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

const pinoImports: Record<string, string> = {
  'static import': "import { pino } from 'pino';\nexport const p = pino;\n",
  'default import': "import pino from 'pino';\nexport const p = pino;\n",
  'type-only import': "import type { Logger } from 'pino';\nexport type L = Logger;\n",
  'subpath import': "import x from 'pino/file';\nexport const y = x;\n",
  'sonic-boom': "import SonicBoom from 'sonic-boom';\nexport const s = SonicBoom;\n",
  're-export': "export * from 'pino';\n",
  'dynamic import': "export const load = () => import('pino');\n",
  require: "export const p = require('pino');\n",
  'import type expression': "export type L = import('pino').Logger;\n",
};

describe('pino import boundary', () => {
  for (const filePath of [
    'apps/api/src/platform/logging/logger.ts',
    'apps/api/src/main.ts',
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
    const code = "import a from 'pino-http';\nimport b from '@scope/pino';\nexport { a, b };\n";
    expect(await importErrors(code, 'apps/api/src/main.ts')).toEqual([]);
  });
});

describe('no console in app source', () => {
  const calls = ['console.log("x");\n', 'console.error(new Error("x"));\n', 'console.warn("x");\n'];

  for (const filePath of [
    'apps/api/src/modules/chat/chat.service.ts',
    'apps/api/src/main.ts',
    'apps/zalo-gateway/src/session/worker.ts',
    'apps/web/app/page.tsx',
    'apps/web/tooling/other.mjs',
  ]) {
    it(`rejects console in ${filePath}`, async () => {
      expect(await consoleErrors(calls[0]!, filePath)).toHaveLength(1);
      expect(await consoleErrors(calls[1]!, filePath)).toHaveLength(1);
      expect(await consoleErrors(calls[2]!, filePath)).toHaveLength(1);
    });
  }

  it.each([
    'apps/api/test/e2e/health.e2e.test.ts',
    'apps/api/src/main.test.ts',
    'apps/web/tooling/check-tokens.mjs', // the CLI checker run by `make web-check`
    'packages/shared/src/index.ts',
    'scripts/tool.mjs',
  ])('allows console in %s', async (filePath) => {
    expect(await consoleErrors(calls[0]!, filePath)).toEqual([]);
  });
});
