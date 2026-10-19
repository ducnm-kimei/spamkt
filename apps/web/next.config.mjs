import { fileURLToPath } from 'node:url';

// Repository root: npm workspaces hoist dependencies there, so standalone output must trace files
// from the root, not from apps/web. The server then lands at .next/standalone/apps/web/server.js.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Self-contained server + traced node_modules for the runtime image (deploy/docker/web.Dockerfile).
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  // Turbopack must share the tracing root, otherwise Next warns and infers a root on its own.
  turbopack: { root: repoRoot },
  poweredByHeader: false,
};

export default nextConfig;
