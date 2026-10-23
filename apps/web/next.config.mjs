import { globSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from 'next/constants.js';
import { SW_PUBLIC_PATH, SW_URL, buildServiceWorker } from './tooling/build-sw.mjs';

// Repository root: npm workspaces hoist dependencies there, so standalone output must trace files
// from the root, not from apps/web. The server then lands at .next/standalone/apps/web/server.js.
const appDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

// Workspace packages export their TypeScript source under this condition (packages/shared
// package.json). Turbopack has no custom resolve conditions, so each package's root export is
// aliased to that source: dev and build compile packages/* with the app and never need a dist/.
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
      // resolveAlias reads relative paths from this app's directory, e.g. ../../packages/shared/src/index.ts.
      aliases[manifest.name] = relative(appDir, join(repoRoot, dirname(manifestPath), source));
    }
  }
  return aliases;
}

/** Applies tooling/workspace-source-loader.cjs to the workspace packages' TypeScript sources. */
const workspaceSourceRule = {
  condition: { path: /^packages\/[^/]+\/src\// },
  loaders: [join(appDir, 'tooling/workspace-source-loader.cjs')],
};

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Self-contained server + traced node_modules for the runtime image (deploy/docker/web.Dockerfile).
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  // Turbopack must share the tracing root, otherwise Next warns and infers a root on its own.
  turbopack: {
    root: repoRoot,
    resolveAlias: workspaceSourceAliases(),
    // Those sources are NodeNext TypeScript ('./errors.js' means './errors.ts') and Turbopack has
    // no extensionAlias: the loader rewrites their relative specifiers. Paths are relative to root.
    rules: Object.fromEntries(
      ['*.ts', '*.tsx', '*.mts'].map((glob) => [glob, workspaceSourceRule]),
    ),
  },
  // No allowedDevOrigins: `next dev` already allows '**.localhost' (any depth), which covers the
  // tenant hosts <tenant>.spa.localhost for /_next/* and HMR.
  poweredByHeader: false,
  // One source for the worker URL: lib/pwa-registration.tsx reads it as process.env.SW_URL.
  env: { SW_URL },
  // The service worker keeps a stable URL at the root (scope /) while the generated file lives in
  // the ignored public/dist/ (tooling/build-sw.mjs).
  rewrites: async () => ({
    beforeFiles: [{ source: SW_URL, destination: SW_PUBLIC_PATH }],
  }),
  // Revalidated on every update check (the registration also sets updateViaCache: 'none'), so a
  // deploy reaches installed apps; same-origin script only.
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

/**
 * `next dev` and `next build` write the worker first (it precaches the public shell only, so it
 * needs no build output): every way of building the app ships a fresh one.
 * @param {string} phase
 */
export default async function config(phase) {
  if (phase === PHASE_DEVELOPMENT_SERVER) await buildServiceWorker({ mode: 'development' });
  if (phase === PHASE_PRODUCTION_BUILD) await buildServiceWorker({ mode: 'production' });
  return nextConfig;
}
