#!/usr/bin/env node
// `make web-check`: colours must come from the theme tokens in app/globals.css (CSS variables /
// Tailwind theme), never raw hex. Scans app/ and components/ recursively (components/ is optional) and
// exits 1 with one `file:line:col` diagnostic per hit. Usage: node tooling/check-tokens.mjs [webRoot]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCANNED_DIRS = ['app', 'components'];
const EXTENSIONS = /\.(?:[cm]?[jt]sx?|css|scss|mdx?|html|json|svg)$/;
// #rgb, #rgba, #rrggbb, #rrggbbaa. Not inside a longer word or an HTML entity (&#123;), and not
// followed by more word characters or a dash, so fragment ids such as `#bead-list` are not matched.
const HEX = /(?<![\w&])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile() && EXTENSIONS.test(entry.name)) yield path;
  }
}

/** Returns every raw hex colour under webRoot/app and webRoot/components as `file:line:col`. */
export function findRawHexColors(webRoot) {
  const hits = [];
  for (const name of SCANNED_DIRS) {
    const dir = join(webRoot, name);
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((text, index) => {
        for (const match of text.matchAll(HEX)) {
          hits.push({
            where: `${relative(webRoot, file)}:${index + 1}:${match.index + 1}`,
            value: match[0],
          });
        }
      });
    }
  }
  return hits;
}

// Run only as a CLI, so tests can import findRawHexColors without side effects.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const webRoot = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
  const hits = findRawHexColors(webRoot);
  for (const { where, value } of hits) {
    console.error(`${where}: raw colour ${value}; use a theme token from app/globals.css`);
  }
  if (hits.length > 0) {
    console.error(`check-tokens: ${hits.length} raw hex colour(s) found`);
    process.exit(1);
  }
  console.log('check-tokens: no raw hex colours in app/ or components/');
}
