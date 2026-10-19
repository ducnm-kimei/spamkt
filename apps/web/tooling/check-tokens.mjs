#!/usr/bin/env node
// `make web-check`: colours must come from the theme tokens in app/globals.css (CSS variables /
// Tailwind theme). Walks the whole web workspace (except build output, dependencies and tooling/) and
// exits 1 with one `file:line:col` diagnostic per raw colour: hex, colour functions, Tailwind arbitrary
// colour values (`bg-[red]`) and named colours in style objects / CSS colour properties.
// Usage: node tooling/check-tokens.mjs [webRoot]
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Hidden directories (.next, .turbo, ...) are skipped too.
const SKIPPED_DIRS = new Set(['node_modules', '.next', 'tooling', 'dist', 'coverage', 'out']);
const EXTENSIONS = /\.(?:[cm]?[jt]sx?|css|scss|mdx?|html|json|svg|webmanifest)$/;
const SCRIPT = /\.(?:[cm]?[jt]sx?|mdx)$/;
const STYLE = /\.(?:css|scss)$/;
// The only place a colour value may be written: a `--color-*` token in the theme file.
const TOKEN_FILE = 'app/globals.css';
const TOKEN_LINE = /^\s*--color-[\w-]+\s*:/;
const KEYWORDS = new Set(['transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'none']);

// #rgb, #rgba, #rrggbb, #rrggbbaa. Not after a word char, `.`, `$`, `#` or `&` (this.#add, &#123;),
// not inside href="#…" / to="#…", and not followed by more word characters or a dash (#bead-list).
const HEX = String.raw`(?<![\w&.$#])(?<!(?:href|to)=\{?["'\x60])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])`;
const RULES = [
  // In scripts, a class private member (`#cafe = 1`, `#cafe;`, `#cafe(`, `#cafe?: T`) is not a colour.
  { files: SCRIPT, re: new RegExp(HEX + String.raw`(?![?!]?\s*[=;:(])`, 'gi') },
  // In stylesheets, an id selector (`#add {`) is not a colour.
  { files: STYLE, re: new RegExp(HEX + String.raw`(?!\s*\{)`, 'gi') },
  { files: /\.(?:md|html|json|svg|webmanifest)$/, re: new RegExp(HEX, 'gi') },
  { files: /./, re: /(?<![\w.$-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi, tokens: true },
  {
    files: /./,
    re: /(?<![\w-])(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|outline|decoration|fill|stroke|accent|caret|divide|placeholder|from|via|to|(?:inset-|drop-|text-)?shadow)-\[(?:color:)?([a-z]+)\]/gi,
  },
  {
    files: SCRIPT,
    re: /(?<![\w-])(?:color|fill|stroke|background|(?:background|border(?:Top|Right|Bottom|Left)?|outline|caret|accent|textDecoration)Color)\s*:\s*["'\x60]([a-z]+)["'\x60]/gi,
  },
  {
    files: STYLE,
    re: /(?<![\w-])(?:color|fill|stroke|background|(?:background|border(?:-[a-z]+)?|outline|caret|accent|text-decoration)-color)\s*:\s*([a-z]+)\s*(?=[;!}]|$)/gi,
  },
];

/** @param {string} dir @returns {Generator<string>} */
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) yield* walk(path);
    } else if (entry.isFile() && EXTENSIONS.test(entry.name)) yield path;
  }
}

/**
 * Scans webRoot; returns the number of files scanned and every raw colour as `file:line:col`.
 * @param {string} webRoot
 */
export function findRawColors(webRoot) {
  /** @type {{ where: string, value: string }[]} */
  const hits = [];
  let files = 0;
  for (const file of walk(webRoot)) {
    files += 1;
    const name = relative(webRoot, file).split(sep).join('/');
    const rules = RULES.filter((rule) => rule.files.test(name));
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((text, index) => {
        const tokenLine = name === TOKEN_FILE && TOKEN_LINE.test(text);
        for (const rule of rules) {
          if (rule.tokens && tokenLine) continue;
          for (const match of text.matchAll(rule.re)) {
            if (match[1] && KEYWORDS.has(match[1].toLowerCase())) continue;
            hits.push({ where: `${name}:${index + 1}:${match.index + 1}`, value: match[0] });
          }
        }
      });
  }
  return { files, hits };
}

/**
 * True when this module is the process entry; Node realpaths it and `node x` may omit `.mjs`.
 * @param {string | undefined} argv1
 * @param {string} moduleUrl
 */
function isDirectRun(argv1, moduleUrl) {
  if (argv1 === undefined) return false;
  const self = realpathSync(fileURLToPath(moduleUrl));
  return [argv1, `${argv1}${extname(self)}`].some((candidate) => {
    try {
      return realpathSync(candidate) === self;
    } catch {
      return false;
    }
  });
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  const webRoot = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
  const { files, hits } = findRawColors(webRoot);
  for (const { where, value } of hits) {
    console.error(`${where}: raw colour ${value}; use a theme token from ${TOKEN_FILE}`);
  }
  console.log(`check-tokens: scanned ${files} file(s), found ${hits.length} raw colour(s)`);
  if (files === 0 || hits.length > 0) process.exit(1);
}
