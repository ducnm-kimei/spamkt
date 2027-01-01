import { globSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from 'next/constants.js';
import { SW_PUBLIC_PATH, SW_URL, buildServiceWorker } from './tooling/build-sw.mjs';

// Standalone server: .next/standalone/apps/customer-web/server.js.
const appDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const SOURCE_CONDITION = '@spamkt/source';

/** @returns {Record<string, string>} */
function workspaceSourceAliases() {
  /** @type {Record<string, string>} */
  const aliases = {};
  for (const manifestPath of globSync('packages/*/package.json', { cwd: repoRoot })) {
    /** @type {{ name?: string, exports?: { '.'?: Record<string, string> } }} */
    const manifest = JSON.parse(readFileSync(join(repoRoot, manifestPath), 'utf8'));
    const source = manifest.exports?.['.']?.[SOURCE_CONDITION];
    if (manifest.name && source) {
      aliases[manifest.name] = relative(appDir, join(repoRoot, dirname(manifestPath), source));
    }
  }
  return aliases;
}

export const BASE_PATH = '/khach';

/** @type {import('next').NextConfig} */
export const nextConfig = {
  basePath: BASE_PATH,
  skipTrailingSlashRedirect: true,
  redirects: async () => [
    {
      // Next may append an optional slash to custom-route regexes. The lookahead and end
      // anchor match only the bare root, so /khach/ cannot redirect back to itself.
      source: '/khach((?!/)$)',
      destination: '/khach/',
      basePath: false,
      permanent: true,
    },
  ],
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot, resolveAlias: workspaceSourceAliases() },
  // A tunnel hostname for `next dev` (compose.call.yaml); unset = Next's own localhost rule.
  ...(process.env.DEV_ORIGIN ? { allowedDevOrigins: [process.env.DEV_ORIGIN] } : {}),
  poweredByHeader: false,
  rewrites: async () => ({
    beforeFiles: [{ source: SW_URL, destination: SW_PUBLIC_PATH }],
  }),
  headers: async () => [
    {
      source: SW_URL,
      headers: [
        { key: 'Cache-Control', value: 'no-cache, max-age=0, must-revalidate' },
        { key: 'Content-Type', value: 'text/javascript; charset=utf-8' },
        { key: 'Content-Security-Policy', value: "default-src 'self'" },
      ],
    },
  ],
};

/** @param {string} phase */
export default async function config(phase) {
  if (phase === PHASE_DEVELOPMENT_SERVER) await buildServiceWorker({ mode: 'development' });
  if (phase === PHASE_PRODUCTION_BUILD) await buildServiceWorker({ mode: 'production' });
  return nextConfig;
}
