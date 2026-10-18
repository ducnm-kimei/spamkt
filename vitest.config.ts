// Root entry for `make test`: the root tooling tests plus one Vitest project per npm workspace. A
// workspace project uses that workspace's own vitest.config.* when it has one (Nest with SWC, web
// with jsdom, ...), so the root never imposes its settings. docs/research is never discovered.
import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Every workspace must expose these. Root checks call them without --if-present, and a workspace
// that lacks one fails here, before any test runs, instead of being skipped.
const REQUIRED_WORKSPACE_SCRIPTS = ['build', 'test', 'typecheck'];

interface Manifest {
  workspaces?: string[];
  scripts?: Record<string, string>;
}

const root = fileURLToPath(new URL('.', import.meta.url));
const readManifest = (dir: string): Manifest =>
  JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as Manifest;

const workspaces = (readManifest('.').workspaces ?? [])
  .flatMap((pattern) => globSync(`${pattern}/package.json`, { cwd: root }))
  .map((manifest) => dirname(manifest))
  .sort();

for (const dir of workspaces) {
  const scripts = readManifest(dir).scripts ?? {};
  const missing = REQUIRED_WORKSPACE_SCRIPTS.filter((name) => !scripts[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Workspace ${dir} is missing required npm scripts: ${missing.join(', ')}`);
  }
}

export default defineConfig({
  test: {
    projects: [{ test: { name: 'tooling', include: ['test/**/*.test.ts'] } }, ...workspaces],
  },
});
