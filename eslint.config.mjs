// Shared ESLint flat config for every workspace (run from the repo root by `make lint`).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// CLAUDE.md invariant 5 / ADR 0001: only apps/zalo-gateway may talk to zca-js.
const ZCA_MESSAGE =
  'zca-js may only be imported in apps/zalo-gateway (ADR 0001). Use the MessagingChannel interface instead.';
const ZCA = '/^zca-js(\\u002F|$)/';

// Covers import/export declarations, `import type` and `import x = require()`.
export const ZCA_RESTRICTED_IMPORTS = {
  paths: [{ name: 'zca-js', message: ZCA_MESSAGE }],
  patterns: [{ group: ['zca-js/*'], message: ZCA_MESSAGE }],
};

// Forms the import rule does not see: import(), require(), template literals, `import('zca-js').T` types.
export const ZCA_RESTRICTED_SYNTAX = [
  `ImportExpression[source.value=${ZCA}]`,
  `ImportExpression[source.quasis.0.value.cooked=${ZCA}]`,
  `CallExpression[callee.name='require'][arguments.0.value=${ZCA}]`,
  `CallExpression[callee.name='require'][arguments.0.quasis.0.value.cooked=${ZCA}]`,
  `TSImportType[source.value=${ZCA}]`,
].map((selector) => ({ selector, message: ZCA_MESSAGE }));

// CLAUDE.md invariant 7: logs go only through the allowlist logger. pino (and its sonic-boom
// stream) only inside packages/logger, so no code writes undeclared fields around it.
const PINO_MESSAGE =
  'pino may only be imported in packages/logger. Log through createLogger / AppLogger from @spamkt/logger.';
const PINO = '/^(pino|sonic-boom)(\\u002F|$)/';
const PINO_RESTRICTED_IMPORTS = {
  paths: ['pino', 'sonic-boom'].map((name) => ({ name, message: PINO_MESSAGE })),
  patterns: [{ group: ['pino/*', 'sonic-boom/*'], message: PINO_MESSAGE }],
};
const PINO_RESTRICTED_SYNTAX = [
  `ImportExpression[source.value=${PINO}]`,
  `ImportExpression[source.quasis.0.value.cooked=${PINO}]`,
  `CallExpression[callee.name='require'][arguments.0.value=${PINO}]`,
  `CallExpression[callee.name='require'][arguments.0.quasis.0.value.cooked=${PINO}]`,
  `TSImportType[source.value=${PINO}]`,
].map((selector) => ({ selector, message: PINO_MESSAGE }));

const ENV_MESSAGE =
  'Read configuration through apps/api/src/platform/config (loadApiConfig / API_CONFIG), not process.env.';

// CLAUDE.md invariant 1: tenant data only through withTenant.
// 1. Database drivers and connection constructors only in apps/api/src/platform/db (and the
//    test-only probes in apps/api/test/support). Elsewhere drizzle-orm (sql, eq), drizzle-orm/pg-core
//    (schema) and drizzle-kit (migration tooling) remain allowed.
// 2. Outside platform/db, only its public index is importable, and apps/api/test/support only from
//    test files. Checked by resolving relative specifiers against the importing file, so `../db/x`
//    from a sibling directory is caught as well as `../../platform/db/x`.
const DB_MESSAGE =
  'Database drivers and pools live only in apps/api/src/platform/db. Use withTenant from apps/api/src/platform/db/index.js.';
const DB_DRIVER =
  '^(pg|pg-pool|pg-native|postgres|drizzle-orm/(node-postgres|postgres-js|pglite|pg-proxy|neon-http|neon-serverless|vercel-postgres|aws-data-api|bun-sql))(/|$)';
const DB_DRIVER_DIRS = ['apps/api/src/platform/db/**', 'apps/api/test/support/**'];

// Forms the import rule does not see: import(), require(), createRequire(...)(), `import('pg').T`.
// ESQuery regexes spell '/' as \u002F.
const DRIVER = `/${DB_DRIVER.replaceAll('/', '\\u002F')}/`;
const DB_RESTRICTED_SYNTAX = [
  `ImportExpression[source.value=${DRIVER}]`,
  `ImportExpression[source.quasis.0.value.cooked=${DRIVER}]`,
  `CallExpression[callee.name='require'][arguments.0.value=${DRIVER}]`,
  `CallExpression[callee.name='require'][arguments.0.quasis.0.value.cooked=${DRIVER}]`,
  `CallExpression[callee.callee.name='createRequire'][arguments.0.value=${DRIVER}]`,
  `TSImportType[source.value=${DRIVER}]`,
].map((selector) => ({ selector, message: DB_MESSAGE }));

// Every import boundary of a file in one place: flat config replaces a rule's options per block.
const importRules = ({ zca = true, db = true, pino = true }) => ({
  '@typescript-eslint/no-restricted-imports': [
    'error',
    {
      paths: [
        ...(zca ? ZCA_RESTRICTED_IMPORTS.paths : []),
        ...(pino ? PINO_RESTRICTED_IMPORTS.paths : []),
      ],
      patterns: [
        ...(zca ? ZCA_RESTRICTED_IMPORTS.patterns : []),
        ...(pino ? PINO_RESTRICTED_IMPORTS.patterns : []),
        ...(db ? [{ regex: DB_DRIVER, message: DB_MESSAGE }] : []),
      ],
    },
  ],
  'no-restricted-syntax': [
    'error',
    ...(zca ? ZCA_RESTRICTED_SYNTAX : []),
    ...(pino ? PINO_RESTRICTED_SYNTAX : []),
    ...(db ? DB_RESTRICTED_SYNTAX : []),
  ],
});

const REPO = path.dirname(fileURLToPath(import.meta.url));
const PLATFORM_DB = 'apps/api/src/platform/db';
const TEST_SUPPORT = 'apps/api/test/support';
const API_PACKAGE = '@spamkt/api';
const PUBLIC_DB = /^apps\/api\/src\/platform\/db(\/index(\.[cm]?[jt]s)?)?$/;

// Literal module specifier of a node; `partial` for a template literal with expressions.
function specifier(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return { value: node.value };
  if (node?.type === 'TemplateLiteral') {
    return { value: node.quasis[0].value.cooked, partial: node.expressions.length > 0 };
  }
  if (node?.type === 'TSLiteralType') return specifier(node.literal);
  return undefined;
}

const dbPrivateModules = {
  meta: {
    type: 'problem',
    schema: [{ type: 'object', properties: { allowTestSupport: { type: 'boolean' } } }],
    messages: {
      private:
        'Import apps/api/src/platform/db only through its index.js (withTenant); its other modules are private.',
      testSupport: 'apps/api/test/support is for test files only.',
    },
  },
  create(context) {
    const allowTestSupport = context.options[0]?.allowTestSupport === true;
    const check = (node, source) => {
      const spec = specifier(source);
      if (!spec) return;
      // Relative paths, and deep imports through the workspace package name (@spamkt/api/...).
      let absolute;
      if (spec.value.startsWith('.')) {
        absolute = path.resolve(path.dirname(context.filename), spec.value);
      } else if (spec.value.startsWith(`${API_PACKAGE}/`)) {
        absolute = path.resolve(REPO, 'apps/api', spec.value.slice(API_PACKAGE.length + 1));
      } else return;
      const target = path.relative(REPO, absolute).split(path.sep).join('/');
      const inside = (dir) => target === dir || target.startsWith(`${dir}/`);
      if (inside(PLATFORM_DB) && (spec.partial || !PUBLIC_DB.test(target))) {
        context.report({ node, messageId: 'private' });
      } else if (inside(TEST_SUPPORT) && !allowTestSupport) {
        context.report({ node, messageId: 'testSupport' });
      }
    };
    const fromSource = (node) => node.source && check(node, node.source);
    return {
      ImportDeclaration: fromSource,
      ExportAllDeclaration: fromSource,
      ExportNamedDeclaration: fromSource,
      ImportExpression: fromSource,
      TSImportType: (node) => check(node, node.source ?? node.argument),
      TSExternalModuleReference: (node) => check(node, node.expression),
      CallExpression(node) {
        const { callee } = node;
        const isRequire =
          (callee.type === 'Identifier' && callee.name === 'require') ||
          (callee.type === 'CallExpression' && callee.callee.name === 'createRequire');
        if (isRequire) check(node, node.arguments[0]);
      },
    };
  },
};

const ALL_FILES = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
// Real test locations only: a `test/` folder inside src/ does not get the test-support exemption.
const TEST_FILES = [
  'apps/*/test/**',
  'packages/*/test/**',
  'test/**',
  '**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs}',
];

export default defineConfig(
  globalIgnores([
    'docs/research/**', // spike reference code, never built or linted
    '**/node_modules/**',
    '**/dist/**',
    '**/build/**',
    '**/coverage/**',
    '**/.next/**',
    '**/next-env.d.ts',
    '.claude/**',
    '.agents/**',
    '.cook/**',
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
  // The zca-js, pino and database import bans. Flat config replaces (does not merge) a rule's
  // options when a later block sets the same rule, so every block that configures
  // @typescript-eslint/no-restricted-imports or no-restricted-syntax goes through importRules.
  { files: [ALL_FILES], rules: importRules({}) },
  { files: DB_DRIVER_DIRS, rules: importRules({ db: false }) },
  { files: ['apps/zalo-gateway/**'], rules: importRules({ zca: false }) },
  { files: ['packages/logger/**'], rules: importRules({ pino: false }) },
  {
    files: [ALL_FILES],
    ignores: [`${PLATFORM_DB}/**`],
    plugins: { spamkt: { rules: { 'db-private-modules': dbPrivateModules } } },
    rules: { 'spamkt/db-private-modules': ['error', { allowTestSupport: false }] },
  },
  {
    files: TEST_FILES,
    ignores: [`${PLATFORM_DB}/**`],
    rules: { 'spamkt/db-private-modules': ['error', { allowTestSupport: true }] },
  },
  // CLAUDE.md invariant 7: app code logs only through @spamkt/logger, never console (free text).
  {
    files: ['apps/**'],
    ignores: TEST_FILES,
    rules: { 'no-console': 'error' },
  },
  // A command-line checker run by `make web-check`, not app code: its report is its output.
  {
    files: ['apps/web/tooling/check-tokens.mjs'],
    rules: { 'no-console': 'off' },
  },
  // definition-of-done §2: API code reads configuration only through apps/api/src/platform/config.
  // Core rules (not the @typescript-eslint ones above), so the zca-js / DB options stay untouched.
  {
    files: ['apps/api/src/**/*.{ts,mts,cts}'],
    ignores: ['apps/api/src/platform/config/**', '**/*.test.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: ENV_MESSAGE },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: ['process', 'node:process'].map((name) => ({
            name,
            importNames: ['env'],
            message: ENV_MESSAGE,
          })),
        },
      ],
    },
  },
);
