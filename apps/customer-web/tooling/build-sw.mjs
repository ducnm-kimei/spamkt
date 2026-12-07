#!/usr/bin/env node
// Bundle the customer worker and revisioned public shell before Next starts or builds.
import { createHash } from 'node:crypto';
import { globSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as bundle } from 'esbuild';
import { isDirectRun } from '../../web/tooling/check-tokens.mjs';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
export const SW_URL = '/sw.js';
export const SW_PUBLIC_PATH = '/dist/sw.js';
export const SW_FILE = `public${SW_PUBLIC_PATH}`;
export const SHELL_FILES = /^(?:offline\.html|icons\/[\w-]+\.png)$/;

/** @param {string} publicDir */
export function shellManifest(publicDir) {
  return globSync('**/*', { cwd: publicDir, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(publicDir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((path) => SHELL_FILES.test(path))
    .sort()
    .map((path) => ({
      url: `/khach/${path}`,
      revision: createHash('sha256')
        .update(readFileSync(join(publicDir, path)))
        .digest('hex')
        .slice(0, 32),
    }));
}

/** @param {{ mode?: 'development' | 'production', publicDir?: string, outFile?: string }} [options] */
export async function buildServiceWorker({
  mode = 'production',
  publicDir = join(APP_DIR, 'public'),
  outFile = join(APP_DIR, SW_FILE),
} = {}) {
  const shell = shellManifest(publicDir);
  const build = createHash('sha256').update(JSON.stringify(shell)).digest('hex').slice(0, 12);
  const result = await bundle({
    entryPoints: [join(APP_DIR, 'sw/worker.ts')],
    absWorkingDir: APP_DIR,
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['chrome109', 'edge109', 'firefox115', 'safari16.4'],
    minify: mode === 'production',
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'silent',
    define: {
      'self.__KHACH_SHELL__': JSON.stringify(shell),
      'self.__KHACH_BUILD__': JSON.stringify(build),
      'process.env.NODE_ENV': JSON.stringify(mode),
    },
  });
  const code = result.outputFiles[0]?.text ?? '';
  if (/(?<!define:)self\.__KHACH_(?:SHELL|BUILD)__|process\.env\.NODE_ENV/.test(code))
    throw new Error('build-sw: customer worker definitions were not injected');
  mkdirSync(dirname(outFile), { recursive: true });
  const temporary = `${outFile}.${process.pid}.tmp`;
  writeFileSync(temporary, code);
  renameSync(temporary, outFile);
  return { code, shell, build };
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  await buildServiceWorker({ mode: process.argv.includes('--dev') ? 'development' : 'production' });
}
