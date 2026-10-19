import { globSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Self-contained server + traced node_modules for the runtime image (deploy/docker/web.Dockerfile).
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  // Turbopack must share the tracing root, otherwise Next warns and infers a root on its own.
  turbopack: { root: repoRoot, resolveAlias: workspaceSourceAliases() },
  // No allowedDevOrigins: `next dev` already allows '**.localhost' (any depth), which covers the
  // tenant hosts <tenant>.spa.localhost for /_next/* and HMR.
  poweredByHeader: false,
};

export default nextConfig;
