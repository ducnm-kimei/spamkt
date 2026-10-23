// Workspace packages are compiled from source by `next dev`/`next build` (Turbopack, through the
// @spamkt/source alias) and Vitest. Turbopack cannot map './x.js' to x.ts, so packages/*/src must
// import each other with the real '.ts' extension (tsc rewrites it to '.js' in dist/,
// rewriteRelativeImportExtensions in tsconfig.base.json). This keeps the web build working.
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
/** A relative specifier ending in .js/.mjs/.cjs/.jsx after from, import or import(. */
const RELATIVE_JS =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"`](\.{1,2}\/[^'"`]+\.(?:[cm]?js|jsx))['"`]/g;

describe('workspace package sources', () => {
  const files = globSync('packages/*/src/**/*.{ts,tsx,mts,cts}', { cwd: root });

  it('are found', () => {
    // Only proves the glob and root are right (an empty list would pass the next test vacuously).
    expect(files.length).toBeGreaterThan(0);
  });

  it('import each other by their .ts file, never by the emitted .js name', () => {
    const offenders = files.flatMap((file) =>
      [...readFileSync(`${root}/${file}`, 'utf8').matchAll(RELATIVE_JS)].map(
        (match) => `${file}: ${match[1]}`,
      ),
    );
    expect(offenders).toEqual([]);
  });

  it('the guard recognises the forms it protects against', () => {
    const sample = [
      "export * from './a.js';",
      "import { b } from '../b.mjs';",
      "import './c.js';",
      'await import(`./d.js`);',
      "import { E } from './e.jsx';",
      "import { f } from './f.cjs';",
      "import { ok } from './ok.ts';",
      "import z from 'zod';",
    ].join('\n');
    expect([...sample.matchAll(RELATIVE_JS)].map((m) => m[1])).toEqual([
      './a.js',
      '../b.mjs',
      './c.js',
      './d.js',
      './e.jsx',
      './f.cjs',
    ]);
  });
});
