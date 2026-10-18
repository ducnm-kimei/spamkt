// Root entry for `make test`: the root tooling tests plus one Vitest project per npm workspace. A
// workspace project extends that workspace's own vitest.config.* when it has one (Nest with SWC, web
// with jsdom, ...), so the root only adds what every workspace needs. docs/research is never discovered.
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig, type TestProjectInlineConfiguration } from 'vitest/config';

// Workspace packages export their TypeScript source under this condition (see packages/shared
// package.json), so tests never depend on a stale or missing dist/. Built runtimes use `default`.
const SOURCE_CONDITION = '@spamkt/source';
// Vite replaces, not extends, its default conditions; these mirror Vite's defaults.
const clientConditions = [SOURCE_CONDITION, 'module', 'browser', 'development|production'];
const serverConditions = [SOURCE_CONDITION, 'module', 'node', 'development|production'];

const OWN_CONFIGS = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.mjs'];

// Every workspace must expose these. Root checks call them without --if-present, and a workspace
// that lacks one fails here, before any test runs, instead of being skipped.
const REQUIRED_WORKSPACE_SCRIPTS = ['build', 'test', 'typecheck'];

interface Manifest {
  name?: string;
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

function workspaceProject(dir: string): TestProjectInlineConfiguration {
  const manifest = readManifest(dir);
  const scripts = manifest.scripts ?? {};
  const missing = REQUIRED_WORKSPACE_SCRIPTS.filter((name) => !scripts[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Workspace ${dir} is missing required npm scripts: ${missing.join(', ')}`);
  }
  const ownConfig = OWN_CONFIGS.map((file) => join(root, dir, file)).find(existsSync);
  return {
    // Merge with the workspace's own config, never with this root config.
    extends: ownConfig ?? false,
    resolve: { conditions: clientConditions },
    ssr: { resolve: { conditions: serverConditions } },
    test: {
      name: manifest.name ?? dir,
      root: join(root, dir),
      // Vitest 5 only excludes node_modules and .git by default; never collect build output.
      exclude: [...configDefaults.exclude, '**/dist/**', '**/.next/**', '**/coverage/**'],
    },
  };
}

export default defineConfig({
  test: {
    projects: [
      { extends: false, test: { name: 'tooling', include: ['test/**/*.test.ts'] } },
      ...workspaces.map(workspaceProject),
    ],
  },
});
