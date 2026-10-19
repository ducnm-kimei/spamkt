// Shared ESLint flat config for every workspace (run from the repo root by `make lint`).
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

// CLAUDE.md invariant 1: tenant data only through withTenant. Database drivers and connection
// constructors stay inside apps/api/src/platform/db; elsewhere drizzle-orm (sql, eq),
// drizzle-orm/pg-core (schema) and drizzle-kit (migration tooling) remain allowed.
const DB_MESSAGE =
  'Database drivers and pools live only in apps/api/src/platform/db. Use withTenant from apps/api/src/platform/db/index.js.';
const DB_DRIVER =
  '^(pg|pg-pool|pg-native|postgres|drizzle-orm/(node-postgres|postgres-js|pglite|pg-proxy|neon-http|neon-serverless|vercel-postgres|aws-data-api|bun-sql))(/|$)';
const PRIVATE_DB_MESSAGE =
  'Import apps/api/src/platform/db through index.js only; test-support.js is for test files only.';
// Specifier of a platform/db module other than the public index (and, for tests, test-support).
const privateDb = (allowed) => `(^|/)platform/db/(?!(${allowed.join('|')})(\\.[cm]?[jt]s)?$)`;

const dbPatterns = (allowed) => [
  { regex: DB_DRIVER, message: DB_MESSAGE },
  { regex: privateDb(allowed), message: PRIVATE_DB_MESSAGE },
  {
    regex: '(^|/)platform/db(/index(\\.[cm]?[jt]s)?)?$',
    importNames: ['runInTenant'],
    message: 'runInTenant is internal to apps/api/src/platform/db. Use withTenant.',
  },
];

// Forms the import rule does not see (import(), require(), `import('pg').T`), for the drivers and
// for private platform/db modules. ESQuery regexes spell '/' as \u002F.
const asSelector = (regex) => `/${regex.replaceAll('/', '\\u002F')}/`;
const SOURCE_FORMS = [
  (re) => `ImportExpression[source.value=${re}]`,
  (re) => `ImportExpression[source.quasis.0.value.cooked=${re}]`,
  (re) => `CallExpression[callee.name='require'][arguments.0.value=${re}]`,
  (re) => `CallExpression[callee.name='require'][arguments.0.quasis.0.value.cooked=${re}]`,
  (re) => `TSImportType[source.value=${re}]`,
];
const dbSyntax = (allowed) =>
  [
    [DB_DRIVER, DB_MESSAGE],
    [privateDb(allowed), PRIVATE_DB_MESSAGE],
  ].flatMap(([regex, message]) =>
    SOURCE_FORMS.map((form) => ({ selector: form(asSelector(regex)), message })),
  );

const TEST_FILES = ['**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs}', '**/test/**'];
const ALL_FILES = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}';

// Both rules, merged for one file group (see the replacement note below).
const boundaryRules = ({ zca, allowed }) => ({
  '@typescript-eslint/no-restricted-imports': [
    'error',
    {
      paths: zca ? ZCA_RESTRICTED_IMPORTS.paths : [],
      patterns: [...(zca ? ZCA_RESTRICTED_IMPORTS.patterns : []), ...dbPatterns(allowed)],
    },
  ],
  'no-restricted-syntax': ['error', ...(zca ? ZCA_RESTRICTED_SYNTAX : []), ...dbSyntax(allowed)],
});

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
  // The zca-js ban. Flat config replaces (does not merge) a rule's options when a later block sets
  // the same rule, so any later block that configures @typescript-eslint/no-restricted-imports or
  // no-restricted-syntax must re-spread ZCA_RESTRICTED_IMPORTS / ZCA_RESTRICTED_SYNTAX.
  {
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    ignores: ['apps/zalo-gateway/**'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', ZCA_RESTRICTED_IMPORTS],
      'no-restricted-syntax': ['error', ...ZCA_RESTRICTED_SYNTAX],
    },
  },
  // The database boundary, layered on the zca-js ban (re-spread above). platform/db itself is exempt.
  {
    files: [ALL_FILES],
    ignores: ['apps/zalo-gateway/**', 'apps/api/src/platform/db/**'],
    rules: boundaryRules({ zca: true, allowed: ['index'] }),
  },
  {
    files: TEST_FILES,
    ignores: ['apps/zalo-gateway/**', 'apps/api/src/platform/db/**'],
    rules: boundaryRules({ zca: true, allowed: ['index', 'test-support'] }),
  },
  {
    files: ['apps/zalo-gateway/**'],
    rules: boundaryRules({ zca: false, allowed: ['index'] }),
  },
);
