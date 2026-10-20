// Regression tests for the root tooling: the zca-js import boundary (CLAUDE.md invariant 5,
// ADR 0001) and the research exclusions. Files are virtual: lintText never touches the disk.
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

const BOUNDARY_RULES = new Set([
  '@typescript-eslint/no-restricted-imports',
  'no-restricted-syntax',
]);

async function boundaryErrors(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  const messages = result?.messages ?? [];
  // A parse error would hide the rule under test; fail loudly instead.
  expect(messages.filter((m) => m.fatal)).toEqual([]);
  return messages.filter((m) => m.ruleId && BOUNDARY_RULES.has(m.ruleId)).map((m) => m.message);
}

const zcaImports: Record<string, string> = {
  'static import': "import { Zalo } from 'zca-js';\nexport const z = Zalo;\n",
  'subpath import': "import { x } from 'zca-js/dist/apis/sendMessage.js';\nexport const y = x;\n",
  're-export': "export * from 'zca-js';\n",
  'dynamic import': "export const load = () => import('zca-js');\n",
  'dynamic import, template literal': 'export const load = () => import(`zca-js`);\n',
  'dynamic import, template subpath':
    'const p = "x";\nexport const l = () => import(`zca-js/${p}`);\n',
  require: "export const z = require('zca-js/package.json');\n",
  'require, template literal': 'export const z = require(`zca-js`);\n',
};

// TypeScript-only syntax, checked in .ts/.tsx files.
const zcaTsImports: Record<string, string> = {
  'type-only import': "import type { API } from 'zca-js';\nexport type A = API;\n",
  'import equals require': "import zca = require('zca-js');\nexport const z = zca;\n",
  'import type expression': "export type T = import('zca-js').API;\n",
  'import type expression, subpath': "export type T = import('zca-js/dist/index.js').API;\n",
};

const casesFor = (filePath: string) =>
  Object.entries(/\.tsx?$/.test(filePath) ? { ...zcaImports, ...zcaTsImports } : zcaImports);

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
    for (const [kind, code] of casesFor(filePath)) {
      it(`rejects ${kind} in ${filePath}`, async () => {
        const errors = await boundaryErrors(code, filePath);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('apps/zalo-gateway');
      });
    }
  }

  for (const filePath of ['apps/zalo-gateway/src/session/worker.ts', 'apps/zalo-gateway/x.mjs']) {
    for (const [kind, code] of casesFor(filePath)) {
      it(`allows ${kind} in ${filePath}`, async () => {
        expect(await boundaryErrors(code, filePath)).toEqual([]);
      });
    }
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

describe('FakeChannel test double boundary', () => {
  const code =
    "import { FakeChannel } from '@spamkt/shared/testing';\nexport const c = FakeChannel;\n";
  const errors = async (filePath: string) => {
    const [result] = await eslint.lintText(code, { filePath });
    expect(result?.messages.filter((m) => m.fatal)).toEqual([]);
    return (result?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-imports');
  };

  it.each([
    'apps/api/src/modules/chat/chat.service.ts',
    'apps/api/src/platform/config/index.ts',
    'apps/zalo-gateway/src/main.ts',
    'packages/shared/src/index.ts',
  ])('rejects it in %s', async (filePath) => {
    const found = await errors(filePath);
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('test files');
  });

  it.each([
    'apps/api/src/modules/chat/chat.service.test.ts',
    'apps/zalo-gateway/src/session/worker.spec.mts',
    'packages/shared/src/fake-channel.test.ts',
    'apps/api/test/chat.e2e.ts',
  ])('allows it in %s', async (filePath) => {
    expect(await errors(filePath)).toEqual([]);
  });

  it('keeps the API process.env ban next to it', async () => {
    const [result] = await eslint.lintText(
      "import { env } from 'node:process';\nexport { env };\n",
      {
        filePath: 'apps/api/src/main.ts',
      },
    );
    expect(result?.messages.map((m) => m.ruleId)).toContain('no-restricted-imports');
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
