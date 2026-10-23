// The Turbopack loader that lets `next dev`/`next build` compile packages/*/src (NodeNext TypeScript
// importing './x.js' for './x.ts'), and the next.config.mjs rule that applies it to those files only.
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import config from '../next.config.mjs';

vi.mock('../tooling/build-sw.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tooling/build-sw.mjs')>()),
  buildServiceWorker: vi.fn(), // config() would otherwise write the worker into the repo
}));

const loader = createRequire(import.meta.url)('../tooling/workspace-source-loader.cjs') as (
  source: string,
) => string;

describe('workspace source loader', () => {
  it('rewrites relative .js specifiers of every import and export form to .ts', () => {
    const source = [
      "export * from './errors.js';",
      "export { a } from '../b/c.js';",
      'import { z } from "./zod-helpers.js";',
      "import './side-effect.js';",
      "const m = await import('./lazy.js');",
      "import type { T } from './types.js';",
    ].join('\n');
    expect(loader(source)).toBe(
      [
        "export * from './errors.ts';",
        "export { a } from '../b/c.ts';",
        'import { z } from "./zod-helpers.ts";',
        "import './side-effect.ts';",
        "const m = await import('./lazy.ts');",
        "import type { T } from './types.ts';",
      ].join('\n'),
    );
  });

  it('leaves package, absolute, non-.js and string-content specifiers alone', () => {
    const source = [
      "import { z } from 'zod';",
      "import x from 'some-lib/index.js';",
      "import y from '/abs/path.js';",
      "import data from './data.json';",
      "const label = 'see ./notes.js for details';",
      'export * from \'./mixed.js";',
    ].join('\n');
    expect(loader(source)).toBe(source);
  });

  it('is applied by next.config.mjs to .ts files under packages/*/src only', async () => {
    const { turbopack } = await config('phase-production-server');
    const rule = turbopack?.rules?.['*.ts'] as {
      condition: { path: RegExp };
      loaders: string[];
    };
    expect(rule.loaders).toEqual([expect.stringMatching(/tooling\/workspace-source-loader\.cjs$/)]);
    const applies = (path: string) => rule.condition.path.test(path);
    expect(applies('packages/shared/src/index.ts')).toBe(true);
    expect(applies('packages/logger/src/index.ts')).toBe(true);
    expect(applies('apps/web/lib/api/client.ts')).toBe(false);
    expect(applies('apps/api/src/main.ts')).toBe(false);
    expect(applies('node_modules/some-lib/packages/x/src/a.ts')).toBe(false);
  });
});
