#!/usr/bin/env node
// Builds the service worker (S0-11e): bundles sw/worker.ts with Workbox from node_modules (no CDN)
// and injects the precache manifest at `self.__WB_MANIFEST`. Production (the `build` script, after
// `next build`): public shell + immutable .next/static files, into public/ which the standalone image
// copies. `--dev` (next.config.mjs, before `next dev`): public shell only, never dev chunks or HMR.
// Output public/dist/sw.js (served at /sw.js): dist/ is ignored by VCS, ESLint, Prettier, web-check
// and the Docker build context. Deterministic: same inputs, same bytes.
import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { isDirectRun } from './check-tokens.mjs';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
/** Script URL; never change it, or installed clients keep the old worker. */
export const SW_URL = '/sw.js';
/** Where the worker is served from public/ (the rewrite target of SW_URL)... */
export const SW_PUBLIC_PATH = '/dist/sw.js';
/** ...and so written, relative to the app. */
export const SW_FILE = `public${SW_PUBLIC_PATH}`;
/** The public shell (S0-11d): identical for every tenant and user, no data in it. */
export const SHELL_FILES = /^(?:offline\.html|icons\/[\w-]+\.png)$/;
/** Next build output whose URL changes with its content or build id: the URL is its revision. */
export const STATIC_FILES = /\.(?:js|css|woff2)$/;

/** Sorted `/`-separated paths of the files under `dir` matching `pattern`.
 * @param {string} dir @param {RegExp} pattern */
function listFiles(dir, pattern) {
  return globSync('**/*', { cwd: dir, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((path) => pattern.test(path))
    .sort();
}

/** @param {string} file */
const contentRevision = (file) =>
  createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 32);

/**
 * @param {{ mode: 'development' | 'production', publicDir: string, staticDir: string }} options
 * @returns {{ url: string, revision: string | null }[]}
 */
export function precacheManifest({ mode, publicDir, staticDir }) {
  const shell = listFiles(publicDir, SHELL_FILES).map((path) => ({
    url: `/${path}`,
    revision: contentRevision(join(publicDir, path)),
  }));
  if (mode === 'development') return shell;
  if (!existsSync(staticDir)) throw new Error(`build-sw: no ${staticDir}; run next build first`);
  const files = listFiles(staticDir, STATIC_FILES).map((path) => ({
    url: `/_next/static/${path}`,
    revision: null,
  }));
  return [...shell, ...files];
}

/**
 * @param {{ mode?: 'development' | 'production', publicDir?: string, staticDir?: string,
 *   outFile?: string }} [options]
 */
export async function buildServiceWorker({
  mode = 'production',
  publicDir = join(APP_DIR, 'public'),
  staticDir = join(APP_DIR, '.next/static'),
  outFile = join(APP_DIR, SW_FILE),
} = {}) {
  const manifest = precacheManifest({ mode, publicDir, staticDir });
  const result = await build({
    entryPoints: [join(APP_DIR, 'sw/worker.ts')],
    absWorkingDir: APP_DIR,
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    // Web Push on iOS starts at 16.4; older engines would only lose the worker, not the app.
    target: ['chrome109', 'edge109', 'firefox115', 'safari16.4'],
    minify: mode === 'production',
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'silent',
    define: {
      'self.__WB_MANIFEST': JSON.stringify(manifest),
      // Workbox drops its development logging when this is 'production'.
      'process.env.NODE_ENV': JSON.stringify(mode),
    },
  });
  const code = result.outputFiles[0]?.text ?? '';
  // esbuild names an injected define in a comment (<define:self.__WB_MANIFEST>) when not minifying.
  if (/(?<!define:)self\.__WB_MANIFEST/.test(code))
    throw new Error('build-sw: manifest was not injected');
  // Atomic: next dev may load its config (and run this) in more than one process.
  mkdirSync(dirname(outFile), { recursive: true });
  const temporary = `${outFile}.${process.pid}.tmp`;
  writeFileSync(temporary, code);
  renameSync(temporary, outFile);
  return { code, manifest };
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  await buildServiceWorker({ mode: process.argv.includes('--dev') ? 'development' : 'production' });
}
