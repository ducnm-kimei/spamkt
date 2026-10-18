// Regression tests for the root tooling: the zca-js import boundary (CLAUDE.md invariant 5,
// ADR 0001) and the research exclusions. Files are virtual: lintText never touches the disk.
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: process.cwd() });

async function boundaryErrors(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax')
    .map((m) => m.message);
}

const zcaImports = {
  'static import': "import { Zalo } from 'zca-js';\nexport const z = Zalo;\n",
  'type-only import': "import type { API } from 'zca-js';\nexport type A = API;\n",
  'subpath import': "import { x } from 'zca-js/dist/apis/sendMessage.js';\nexport const y = x;\n",
  're-export': "export * from 'zca-js';\n",
  'dynamic import': "export const load = () => import('zca-js');\n",
  require: "export const z = require('zca-js/package.json');\n",
};

const outsideGateway = [
  'apps/api/src/modules/chat/chat.service.ts',
  'apps/api/src/main.ts',
  'apps/web/app/page.tsx',
  'apps/worker/src/index.mts',
  'packages/shared/src/index.ts',
  'test/helper.ts',
  'scripts/tool.mjs',
];

describe('zca-js import boundary', () => {
  for (const filePath of outsideGateway) {
    for (const [kind, code] of Object.entries(zcaImports)) {
      it(`rejects ${kind} in ${filePath}`, async () => {
        const errors = await boundaryErrors(code, filePath);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('apps/zalo-gateway');
      });
    }
  }

  for (const [kind, code] of Object.entries(zcaImports)) {
    it(`allows ${kind} in apps/zalo-gateway`, async () => {
      expect(await boundaryErrors(code, 'apps/zalo-gateway/src/session/worker.ts')).toEqual([]);
    });
  }

  it('does not flag look-alike packages', async () => {
    const code =
      "import a from 'zca-js-helpers';\nimport b from '@scope/zca-js';\nexport { a, b };\n";
    expect(await boundaryErrors(code, 'apps/api/src/main.ts')).toEqual([]);
  });

  it('applies to files that are actually linted, not only virtual paths', async () => {
    expect(await eslint.isPathIgnored('apps/api/src/main.ts')).toBe(false);
    expect(await eslint.isPathIgnored('packages/shared/src/index.ts')).toBe(false);
  });
});

describe('research and build outputs are excluded', () => {
  it.each([
    'docs/research/zca-spike/src/main.ts',
    'docs/research/web-push-wsm/ref/sw.js',
    'apps/api/dist/main.js',
    'apps/web/.next/server/app/page.js',
    'node_modules/zca-js/index.js',
  ])('ignores %s', async (filePath) => {
    expect(await eslint.isPathIgnored(filePath)).toBe(true);
  });

  it('does not report the zca-js import in the spike code', async () => {
    const results = await eslint.lintText("import { Zalo } from 'zca-js';\n", {
      filePath: 'docs/research/zca-spike/src/main.ts',
    });
    expect(results.flatMap((r) => r.messages).filter((m) => m.severity === 2)).toEqual([]);
  });
});
