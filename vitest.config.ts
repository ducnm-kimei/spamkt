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
// apps/api only (S1-12e): Vitest also passes the server conditions to Node as --conditions for
// externalized packages, and `module` makes Node pick the AWS SDK's extensionless ESM build
// (dist-es), which it cannot load. Without `module`, `node` selects its CommonJS build. Inlining
// @aws-sdk/* and @smithy/* (server.deps.inline, ssr.noExternal) did not change the failure.
const serverConditionsNoModule = serverConditions.filter((c) => c !== 'module');
const NO_MODULE_WORKSPACES = new Set(['apps/api']);

const OWN_CONFIGS = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.mjs'];

// Test files that need the database to themselves (the outbox relay claims pending events of every
// tenant, so it would race the suites that assert their events are still pending). Each workspace
// that has some gets a second project `<name>:serial` for them: one file at a time (one worker), in
// a group of its own (sequence.groupOrder 1, 2, ...), so it runs after every other project and
// alone, also apart from another workspace's serial project. Its workspace's `test` script names it.
const SERIAL_TESTS = '**/*.serial.test.ts';

// Workspaces whose tests wait on real IO: child processes compiling TypeScript with SWC, HTTP to a
// dev server, fsynced files (zalo-gateway); Postgres and Valkey round trips (api). apps/web has no
// IO but renders whole screens in jsdom with user-event (the permission matrix has ~130 radios): well
// under a second idle. All of them take seconds under machine load (local CI beside other stacks,
// #202), so Vitest's 5 s test and 10 s hook defaults raced them. Their tests and hooks get SLOW_TEST_MS instead; waits
// inside a test use `eventually` from @spamkt/shared/testing/eventually (10 s), which stays well
// inside it. An explicit per-test timeout still wins.
const SLOW_WORKSPACES = new Set(['apps/api', 'apps/web', 'apps/zalo-gateway']);
const SLOW_TEST_MS = 30_000;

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

/** `serialGroup` (1, 2, ...): the workspace's serial project in that group; else its normal one. */
function workspaceProject(dir: string, serialGroup?: number): TestProjectInlineConfiguration {
  const serial = serialGroup !== undefined;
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
    ssr: {
      resolve: {
        conditions: NO_MODULE_WORKSPACES.has(dir) ? serverConditionsNoModule : serverConditions,
      },
    },
    test: {
      name: `${manifest.name ?? dir}${serial ? ':serial' : ''}`,
      root: join(root, dir),
      ...(SLOW_WORKSPACES.has(dir) && { testTimeout: SLOW_TEST_MS, hookTimeout: SLOW_TEST_MS }),
      // Vitest 5 only excludes node_modules and .git by default; never collect build output.
      exclude: [
        ...configDefaults.exclude,
        '**/dist/**',
        '**/.next/**',
        '**/coverage/**',
        ...(serial ? [] : [SERIAL_TESTS]),
      ],
      ...(serial && {
        include: [SERIAL_TESTS],
        fileParallelism: false,
        maxWorkers: 1,
        sequence: { groupOrder: serialGroup },
      }),
    },
  };
}

const hasSerialTests = (dir: string) =>
  globSync(SERIAL_TESTS, { cwd: join(root, dir), exclude: ['**/node_modules/**'] }).length > 0;

export default defineConfig({
  test: {
    projects: [
      // The tooling tests run real ESLint (type-aware parsing) and take seconds under machine load, like the workspaces above.
      {
        extends: false,
        test: {
          name: 'tooling',
          include: ['test/**/*.test.ts'],
          testTimeout: SLOW_TEST_MS,
          hookTimeout: SLOW_TEST_MS,
        },
      },
      ...workspaces.map((dir) => workspaceProject(dir)),
      ...workspaces.filter(hasSerialTests).map((dir, i) => workspaceProject(dir, i + 1)),
    ],
  },
});
