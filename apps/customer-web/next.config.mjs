import { globSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const nextConfig = {
  basePath: BASE_PATH,
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot, resolveAlias: workspaceSourceAliases() },
  poweredByHeader: false,
};

export default nextConfig;
