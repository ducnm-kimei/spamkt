// Turbopack loader for packages/*/src (next.config.mjs). Those sources are NodeNext TypeScript:
// './x.js' names x.ts or x.tsx ('./x.mjs' names x.mts), and Turbopack has no extensionAlias.
// A relative specifier is rewritten only when that TypeScript sibling exists next to the importing
// file, so a real x.js and anything that is not a module path stay untouched.
// Forms: `from '…'` (import and export-from), side-effect `import '…'`, `import('…')` with single or
// double quotes. Unsupported (left as is): backtick dynamic imports and new URL('…', import.meta.url).
/* eslint-disable @typescript-eslint/no-require-imports -- a CommonJS webpack-style loader */
const { existsSync } = require('node:fs');
const { dirname, resolve } = require('node:path');

const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]+?)\.(m?)js\2/g;

/** @param {string} source */
module.exports = function workspaceSourceLoader(source) {
  const dir = dirname(this.resourcePath);
  return source.replace(SPECIFIER, (match, lead, quote, path, m) => {
    const candidates = m ? ['.mts'] : ['.ts', '.tsx'];
    const ext = candidates.find((candidate) => existsSync(resolve(dir, `${path}${candidate}`)));
    return ext ? `${lead}${quote}${path}${ext}${quote}` : match;
  });
};
