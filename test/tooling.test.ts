// Regression tests for the root tooling: the zca-js import boundary (CLAUDE.md invariant 5,
// ADR 0001), the FakeChannel test double boundary and the research exclusions. Lint inputs are
// virtual: lintText never touches the disk.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
// As `npm run lint:eslint` (make lint) runs it: the root config named explicitly (`--config`), so
// ESLint 10 never takes a nested config, e.g. node_modules/zca-js/eslint.config.js (S0-10g8).
const LINT_CONFIG = 'eslint.config.mjs';
const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: LINT_CONFIG });

/** Root files of a tsconfig's program, relative to `dir`, as tsc resolves include/exclude. */
function programFiles(configPath: string, dir: string): string[] {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      },
    },
  );
  return (parsed?.fileNames ?? []).map((f) => f.slice(dir.length));
}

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
  const testDoubleErrors = async (code: string, filePath: string) => {
    const [result] = await eslint.lintText(code, { filePath });
    expect(result?.messages.filter((m) => m.fatal)).toEqual([]);
    return (result?.messages ?? []).filter((m) => m.ruleId === 'spamkt/no-test-doubles');
  };

  const importForms: Record<string, string> = {
    'static import':
      "import { FakeChannel } from '@spamkt/shared/testing';\nexport const c = FakeChannel;\n",
    're-export': "export * from '@spamkt/shared/testing';\n",
    'dynamic import': "export const load = () => import('@spamkt/shared/testing');\n",
    'dynamic import, template literal':
      'export const load = () => import(`@spamkt/shared/testing`);\n',
    require: "export const c = require('@spamkt/shared/testing');\n",
    'relative import': "export { FakeChannel } from './fake-channel.js';\n",
    'relative dynamic import': "export const load = () => import('../src/fake-channel');\n",
    'deep import through the package name':
      "export { FakeChannel } from '@spamkt/shared/src/fake-channel.ts';\n",
    'template literal with expression':
      'const p = "x";\nexport const l = () => import(`./fake-channel${p}`);\n',
  };
  const tsImportForms: Record<string, string> = {
    'type-only import':
      "import type { FakeChannel } from '@spamkt/shared/testing';\nexport type F = FakeChannel;\n",
    'import type expression': "export type F = import('@spamkt/shared/testing').FakeChannel;\n",
    'import equals require': "import t = require('@spamkt/shared/testing');\nexport const c = t;\n",
  };

  const productionFiles = [
    'apps/api/src/modules/chat/chat.service.ts',
    'apps/api/src/platform/config/index.ts',
    'apps/api/src/platform/db/index.ts',
    'apps/zalo-gateway/src/main.ts',
    'packages/shared/src/index.ts',
    'scripts/tool.mjs',
  ];
  for (const filePath of productionFiles) {
    const forms = /\.ts$/.test(filePath) ? { ...importForms, ...tsImportForms } : importForms;
    for (const [kind, code] of Object.entries(forms)) {
      it(`rejects ${kind} in ${filePath}`, async () => {
        const found = await testDoubleErrors(code, filePath);
        expect(found).toHaveLength(1);
        expect(found[0]?.message).toContain('test files');
      });
    }
  }

  it.each([
    'apps/api/src/modules/chat/chat.service.test.ts',
    'apps/api/src/modules/chat/chat.service.spec.ts',
    'apps/zalo-gateway/src/session/worker.spec.mts',
    'packages/shared/src/fake-channel.test.ts',
    'apps/api/test/chat.e2e.ts',
  ])('allows every form in %s', async (filePath) => {
    for (const code of Object.values({ ...importForms, ...tsImportForms })) {
      expect(await testDoubleErrors(code, filePath)).toEqual([]);
    }
  });

  it('does not flag look-alike modules', async () => {
    const code =
      "import a from './fake-channel.test-utils.js';\nimport b from '@spamkt/shared/testing-x';\nexport { a, b };\n";
    expect(await testDoubleErrors(code, 'apps/api/src/main.ts')).toEqual([]);
  });

  it('keeps the API process.env ban, test files (*.test.ts) excepted only', async () => {
    const code = "import { env } from 'node:process';\nexport const a = env.A ?? process.env.B;\n";
    const rules = async (filePath: string) => {
      const [result] = await eslint.lintText(code, { filePath });
      return (result?.messages ?? []).map((m) => m.ruleId);
    };
    for (const filePath of [
      'apps/api/src/main.ts',
      'apps/api/src/x.spec.ts',
      'apps/api/src/x.test.mts',
    ]) {
      expect(await rules(filePath)).toEqual(['no-restricted-imports', 'no-restricted-properties']);
    }
    expect(await rules('apps/api/src/x.test.ts')).toEqual([]);
  });
});

// The fake must not ship: no dist/ output and no export outside the "@spamkt/source" condition.
describe('FakeChannel is not part of the built package', () => {
  const sharedDir = fileURLToPath(new URL('../packages/shared/', import.meta.url));

  it('exports ./testing only under the @spamkt/source condition', () => {
    const manifest = JSON.parse(readFileSync(join(sharedDir, 'package.json'), 'utf8')) as {
      exports: Record<string, Record<string, string>>;
    };
    expect(manifest.exports['./testing']).toEqual({ '@spamkt/source': './src/fake-channel.ts' });
  });

  it('leaves fake-channel.ts out of the build (tsconfig.build.json)', () => {
    const files = programFiles(join(sharedDir, 'tsconfig.build.json'), sharedDir);
    expect(files).toContain('src/index.ts');
    expect(files.filter((f) => /fake-channel/.test(f))).toEqual([]);
  });

  // Node resolution as a built runtime sees it (no condition) versus tests and dev (the condition).
  const resolve = (conditions: string[]) =>
    spawnSync(
      process.execPath,
      [
        ...conditions,
        '--input-type=module',
        '-e',
        "console.log(import.meta.resolve('@spamkt/shared/testing'))",
      ],
      { cwd: sharedDir, encoding: 'utf8' },
    );

  it('does not resolve @spamkt/shared/testing without the source condition', () => {
    const run = resolve([]);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('ERR_PACKAGE_PATH_NOT_EXPORTED');
  });

  it('resolves it to the TypeScript source under the condition', () => {
    const run = resolve(['--conditions=@spamkt/source']);
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toMatch(/\/packages\/shared\/src\/fake-channel\.ts$/);
  });
});

// A co-located test may import @spamkt/shared/testing, which the builds (customConditions: [])
// cannot resolve: every file the lint treats as a test (TEST_FILES) must stay out of the build.
describe('production builds leave test files out', () => {
  const probes = ['test', 'spec'].flatMap((kind) =>
    ['ts', 'tsx', 'mts', 'cts'].map((ext) => `src/deep/probe.${kind}.${ext}`),
  );

  it.each(['apps/api', 'apps/zalo-gateway', 'packages/shared'])('%s', async (workspace) => {
    // ESLint sees each probe as a test file: the FakeChannel ban is off there, on in main.ts.
    const banned = async (file: string) =>
      (await eslint.calculateConfigForFile(join(repoRoot, workspace, file)))?.rules?.[
        'spamkt/no-test-doubles'
      ];
    expect(await banned('src/main.ts')).toBeDefined();
    for (const probe of probes) expect(await banned(probe)).toBeUndefined();

    // The real tsconfig chain, over a tree holding main.ts and the probes, all importing the fake.
    const tmp = mkdtempSync(join(tmpdir(), 'spamkt-build-'));
    try {
      const dir = join(tmp, workspace, '/');
      cpSync(join(repoRoot, 'tsconfig.base.json'), join(tmp, 'tsconfig.base.json'));
      for (const file of ['tsconfig.json', 'tsconfig.build.json', 'src/main.ts', ...probes]) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        if (file.startsWith('tsconfig')) cpSync(join(repoRoot, workspace, file), join(dir, file));
        else writeFileSync(join(dir, file), "export * from '@spamkt/shared/testing';\n");
      }
      expect(programFiles(join(dir, 'tsconfig.build.json'), dir)).toEqual(['src/main.ts']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('research, design reference and build outputs are excluded', () => {
  it.each([
    'docs/research/zca-spike/src/main.ts',
    'docs/research/web-push-wsm/ref/sw.js',
    'docs/design/demo/src/main.tsx',
    'docs/design/demo/scripts/verify.mjs',
    'apps/api/dist/main.js',
    'apps/web/.next/server/app/page.js',
    'node_modules/zca-js/index.js',
    'node_modules/zca-js/dist/index.js', // installed, next to zca-js's own eslint.config.js
    'apps/zalo-gateway/node_modules/zca-js/dist/index.js',
  ])('ignores %s', async (filePath) => {
    expect(await eslint.isPathIgnored(filePath)).toBe(true);
  });

  it('runs the repo lint with the root config only', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['lint:eslint']).toMatch(new RegExp(`^eslint \\. --config ${LINT_CONFIG} `));
  });

  it('ignores the installed zca-js wherever npm put it, its own eslint.config.js included', async () => {
    // Resolved as the gateway resolves it (hoisted or nested), never a hard-coded location.
    const entry = createRequire(join(repoRoot, 'apps/zalo-gateway/package.json')).resolve('zca-js');
    const pkg = entry.slice(0, entry.lastIndexOf('zca-js') + 'zca-js'.length);
    for (const file of [entry, join(pkg, 'dist/index.js'), join(pkg, 'eslint.config.js')]) {
      expect(await eslint.isPathIgnored(relative(repoRoot, file))).toBe(true);
    }
  });

  it('does not report the zca-js import in the spike code', async () => {
    const results = await eslint.lintText("import { Zalo } from 'zca-js';\n", {
      filePath: 'docs/research/zca-spike/src/main.ts',
    });
    expect(results.flatMap((r) => r.messages).filter((m) => m.severity === 2)).toEqual([]);
  });
});
