// The Turbopack loader that lets `next dev`/`next build` compile packages/*/src (NodeNext TypeScript
// importing './x.js' for './x.ts'), and the next.config.mjs rules that apply it to those files only.
// The loader runs for real against a fixture directory in a temporary folder.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import config from '../next.config.mjs';

type Loader = (this: { resourcePath: string }, source: string) => string;
const loader = createRequire(import.meta.url)('../tooling/workspace-source-loader.cjs') as Loader;

// packages/demo/src/{index.ts, errors.ts, view.tsx, helper.js, worker.mts, nested/deep.ts}
const fixture = mkdtempSync(join(tmpdir(), 'spamkt-ws-'));
const src = join(fixture, 'src');
mkdirSync(join(src, 'nested'), { recursive: true });
for (const file of ['errors.ts', 'view.tsx', 'helper.js', 'worker.mts', 'nested/deep.ts']) {
  writeFileSync(join(src, file), '');
}
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const load = (source: string, file = 'index.ts') =>
  loader.call({ resourcePath: join(src, file) }, source);

describe('workspace source loader', () => {
  it('rewrites to the TypeScript sibling that exists, in every supported form', () => {
    const source = [
      "export * from './errors.js';",
      "export { a } from './nested/deep.js';",
      'import { View } from "./view.js";',
      "import './errors.js';",
      "const m = await import('./nested/deep.js');",
      "import type { W } from './worker.mjs';",
    ].join('\n');
    expect(load(source)).toBe(
      [
        "export * from './errors.ts';",
        "export { a } from './nested/deep.ts';",
        'import { View } from "./view.tsx";',
        "import './errors.ts';",
        "const m = await import('./nested/deep.ts');",
        "import type { W } from './worker.mts';",
      ].join('\n'),
    );
  });

  it('resolves against the importing file', () => {
    expect(load("export * from '../errors.js';", 'nested/deep.ts')).toBe(
      "export * from '../errors.ts';",
    );
  });

  it('leaves real .js files, missing files, packages and non-module text alone', () => {
    const source = [
      "import { h } from './helper.js';", // a real .js file
      "import { g } from './missing.js';",
      "import { z } from 'zod';",
      "import x from 'some-lib/index.js';",
      "import data from './data.json';",
      "const label = 'see ./errors.js for details';",
      'export * from \'./errors.js";', // mismatched quotes
      'const lazy = import(`./errors.js`);', // unsupported: backtick
      "const url = new URL('./errors.js', import.meta.url);", // unsupported: new URL
    ].join('\n');
    expect(load(source)).toBe(source);
  });

  it('is applied by next.config.mjs to .ts, .tsx and .mts under packages/*/src only', async () => {
    const { turbopack } = await config('phase-production-server');
    // condition.path is relative to turbopack.root, which must stay the repository root.
    expect(turbopack?.root).toBe(fileURLToPath(new URL('../../../', import.meta.url)));
    const rules = turbopack?.rules as Record<
      string,
      { condition: { path: RegExp }; loaders: string[] }
    >;
    expect(Object.keys(rules).sort()).toEqual(['*.mts', '*.ts', '*.tsx']);
    for (const rule of Object.values(rules)) {
      expect(rule.loaders).toEqual([
        expect.stringMatching(/tooling\/workspace-source-loader\.cjs$/),
      ]);
      const applies = (path: string) => rule.condition.path.test(path);
      expect(applies('packages/shared/src/index.ts')).toBe(true);
      expect(applies('packages/logger/src/index.ts')).toBe(true);
      expect(applies('apps/web/lib/api/client.ts')).toBe(false);
      expect(applies('apps/api/src/main.ts')).toBe(false);
      expect(applies('node_modules/some-lib/packages/x/src/a.ts')).toBe(false);
    }
  });
});
