// Shared ESLint flat config for every workspace (run from the repo root by `make lint`).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import { builtinRules } from 'eslint/use-at-your-own-risk';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Forms the import rule does not see: import(), require(), createRequire(...)(), template literals,
// `import('x').T` types. One list for every boundary, so zca-js, pino and the DB driver cover the
// same forms. ESQuery regexes spell '/' as \u002F.
function restrictedSyntax(regex, message) {
  const re = `/${regex.replaceAll('/', '\\u002F')}/`;
  return [
    `ImportExpression[source.value=${re}]`,
    `ImportExpression[source.quasis.0.value.cooked=${re}]`,
    `CallExpression[callee.name='require'][arguments.0.value=${re}]`,
    `CallExpression[callee.name='require'][arguments.0.quasis.0.value.cooked=${re}]`,
    `CallExpression[callee.callee.name='createRequire'][arguments.0.value=${re}]`,
    `CallExpression[callee.callee.name='createRequire'][arguments.0.quasis.0.value.cooked=${re}]`,
    `TSImportType[source.value=${re}]`,
  ].map((selector) => ({ selector, message }));
}

// CLAUDE.md invariant 5 / ADR 0001: only apps/zalo-gateway may talk to zca-js.
const ZCA_MESSAGE =
  'zca-js may only be imported in apps/zalo-gateway (ADR 0001). Use the MessagingChannel interface instead.';
const ZCA = '^zca-js(/|$)';

// CLAUDE.md invariant 7: logs go only through the allowlist logger. The pino family (pino, every
// pino-* such as pino-http or pino-pretty, nestjs-pino, and the sonic-boom / thread-stream
// streams) only inside packages/logger, so no code writes undeclared fields around it.
const PINO_MESSAGE =
  'pino may only be imported in packages/logger. Log through createLogger / AppLogger from @spamkt/logger.';
const PINO = '^(pino(-[^/]*)?|nestjs-pino|sonic-boom|thread-stream)(/|$)';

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
const DB_DRIVER_DIRS = [
  'apps/api/src/platform/db/**',
  'apps/api/test/support/**',
  'apps/zalo-gateway/src/db/**', // S2-07c: the gateway's only DB module, role spa_gateway.
];

// Every import boundary of a file in one place: flat config replaces a rule's options per block.
// The import rule covers import/export declarations, `import type` and `import x = require()`.
const importRules = ({ zca = true, db = true, pino = true }) => {
  const bans = [
    zca && [ZCA, ZCA_MESSAGE],
    pino && [PINO, PINO_MESSAGE],
    db && [DB_DRIVER, DB_MESSAGE],
  ].filter(Boolean);
  return {
    '@typescript-eslint/no-restricted-imports': [
      'error',
      { patterns: bans.map(([regex, message]) => ({ regex, message })) },
    ],
    'no-restricted-syntax': ['error', ...bans.flatMap((ban) => restrictedSyntax(...ban))],
  };
};

// CLAUDE.md invariant 7: no raw process.stdout / process.stderr writes in app code (they skip
// the allowlist). The core rule under its own names, so its options never replace the bans above.
const STD_WRITE = {
  selector: [
    'MemberExpression:matches([property.name=/^(write|end)$/], [property.value=/^(write|end)$/])',
    '[object.object.name="process"]',
    ':matches([object.property.name=/^std(out|err)$/], [object.property.value=/^std(out|err)$/])',
  ].join(''),
  message: 'Do not write to process.stdout / process.stderr: log through @spamkt/logger.',
};
// The console module (`import c from 'node:console'`, `require('console')`): no-console only sees
// the global.
const CONSOLE_MESSAGE = 'Do not import the console module: log through @spamkt/logger.';
const CONSOLE_MODULE = '^(node:)?console$';
const CONSOLE_IMPORT = [
  ...['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration'].map((type) => ({
    selector: `${type}[source.value=/${CONSOLE_MODULE}/]`,
    message: CONSOLE_MESSAGE,
  })),
  {
    selector: `TSExternalModuleReference[expression.value=/${CONSOLE_MODULE}/]`,
    message: CONSOLE_MESSAGE,
  },
  ...restrictedSyntax(CONSOLE_MODULE, CONSOLE_MESSAGE),
];
const restricted = builtinRules.get('no-restricted-syntax');
const output = { rules: { 'no-process-write': restricted, 'no-console-module': restricted } };

// Issue #194 (CLAUDE.md invariant 7): user_credentials (the password hash) is read and written only
// by apps/api/src/modules/auth/credentials.repository.ts; the schema declares it. No other app or
// package source file may import the Drizzle table, reach it as a member (`schema.x`, `tx.query.x`)
// or name the table in SQL text. Tests keep their access (isolation suites).
const CREDENTIALS_MESSAGE =
  'user_credentials is accessed only in apps/api/src/modules/auth/credentials.repository.ts (issue #194).';
const CREDENTIALS_TABLE = '/userCredentials|user_credentials/';
const CREDENTIAL_ACCESS = [
  `ImportSpecifier[imported.name=${CREDENTIALS_TABLE}]`,
  `ExportSpecifier[local.name=${CREDENTIALS_TABLE}]`,
  `MemberExpression[property.name=${CREDENTIALS_TABLE}]`,
  `MemberExpression[property.value=${CREDENTIALS_TABLE}]`,
  `Property[key.name=${CREDENTIALS_TABLE}]`,
  `Literal[value=${CREDENTIALS_TABLE}]`,
  `TemplateElement[value.raw=${CREDENTIALS_TABLE}]`,
].map((selector) => ({ selector, message: CREDENTIALS_MESSAGE }));
const CREDENTIALS_OWNERS = [
  'apps/api/src/db/schema/index.ts',
  'apps/api/src/modules/auth/credentials.repository.ts',
];
const credentials = { rules: { 'no-credential-access': restricted } };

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

// Calls `check(node, specifierNode)` for every way a module is referenced: import/export
// declarations, import(), require(), createRequire(...)(), `import x = require()`, `import('m').T`.
function moduleReferences(check) {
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
}

// FakeChannel reports every send as `sent` without reaching Zalo: in production code that loses
// messages silently (invariants 4 and 6). Bans the `@spamkt/shared/testing` subpath and any path
// to the fake-channel module (relative, or deep through the package name), in every import form.
// A dedicated rule, so the zca-js / DB / process.env options of the shared rules stay untouched.
const TEST_DOUBLE = /^@spamkt\/shared\/testing(\/|$)|(^|\/)fake-channel(\.[cm]?[jt]sx?)?$/;
const TEST_DOUBLE_PREFIX = /^@spamkt\/shared\/testing(\/|$)|(^|\/)fake-channel/;

const noTestDoubles = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      testDouble: '@spamkt/shared/testing (FakeChannel) may only be imported in test files.',
    },
  },
  create(context) {
    return moduleReferences((node, source) => {
      const spec = specifier(source);
      if (!spec) return;
      if ((spec.partial ? TEST_DOUBLE_PREFIX : TEST_DOUBLE).test(spec.value)) {
        context.report({ node, messageId: 'testDouble' });
      }
    });
  },
};

// CLAUDE.md invariant 1 exception 3 (S1-03): withPlatform / withPlatformTenant (spa_platform) only in
// apps/api/src/modules/platform (the dev seed goes through its tenant-bootstrap.ts) and tests.
// Everywhere else a reference to the public index that can reach them is refused: the names (aliases included), a namespace import,
// and forms that hand over the whole module (import(), require(), import x = require()). A
// re-export of them (or `export *`) is refused everywhere, so no module can widen the fence.
const PLATFORM_HELPERS = new Set(['withPlatform', 'withPlatformTenant']);
const isHelper = (id) => PLATFORM_HELPERS.has(id?.name ?? id?.value);
function platformReference(node) {
  switch (node.type) {
    case 'ImportDeclaration':
      return node.specifiers.some(
        (s) =>
          s.type === 'ImportNamespaceSpecifier' ||
          (s.type === 'ImportSpecifier' && isHelper(s.imported)),
      );
    case 'ExportAllDeclaration':
      return true;
    case 'ExportNamedDeclaration':
      return node.specifiers.some((s) => isHelper(s.local));
    case 'TSImportType':
      return isHelper(node.qualifier); // types only, unless it names a helper
    default:
      return true; // import(), require(), createRequire()(), import x = require(): whole module
  }
}

const dbPrivateModules = {
  meta: {
    type: 'problem',
    schema: [
      {
        type: 'object',
        properties: { allowTestSupport: { type: 'boolean' }, allowPlatform: { type: 'boolean' } },
      },
    ],
    messages: {
      private:
        'Import apps/api/src/platform/db only through its index.js (withTenant); its other modules are private.',
      testSupport: 'apps/api/test/support is for test files only.',
      platform:
        'withPlatform / withPlatformTenant (spa_platform) are only for apps/api/src/modules/platform and tests, and are never re-exported.',
    },
  },
  create(context) {
    const allowTestSupport = context.options[0]?.allowTestSupport === true;
    const allowPlatform = context.options[0]?.allowPlatform === true;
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
      } else if (PUBLIC_DB.test(target) && platformReference(node)) {
        const reexport = node.type.startsWith('Export');
        if (reexport || !allowPlatform) context.report({ node, messageId: 'platform' });
        if (node.type === 'ImportDeclaration') {
          for (const s of node.specifiers) {
            if (s.type === 'ImportNamespaceSpecifier' || isHelper(s.imported))
              bound.add(s.local.name);
          }
        }
      } else if (inside(TEST_SUPPORT) && !allowTestSupport) {
        context.report({ node, messageId: 'testSupport' });
      }
    };
    // Local re-exports, checked once every import is known: exporting a binding of a helper or of
    // the namespace (`export { wp }`, `export { db as x }`, `export default wp`, `export const x =
    // wp` or `= db.withPlatform`). Wrapping a helper in a named service function is the design and
    // stays allowed: what apps/api/src/modules/platform exports is a review decision.
    const bound = new Set();
    const exported = [];
    const refersToHelper = (e) =>
      (e?.type === 'Identifier' && bound.has(e.name)) ||
      (e?.type === 'MemberExpression' && refersToHelper(e.object)) ||
      ((e?.type === 'TSAsExpression' || e?.type === 'TSNonNullExpression') &&
        refersToHelper(e.expression));
    const references = moduleReferences(check);
    return {
      ...references,
      ExportNamedDeclaration(node) {
        references.ExportNamedDeclaration(node);
        if (!node.source) exported.push(node);
      },
      ExportDefaultDeclaration: (node) => exported.push(node),
      'Program:exit'() {
        for (const node of exported) {
          const leaks =
            node.type === 'ExportDefaultDeclaration'
              ? refersToHelper(node.declaration)
              : node.specifiers.some((s) => bound.has(s.local.name)) ||
                (node.declaration?.declarations ?? []).some((d) => refersToHelper(d.init));
          if (leaks) context.report({ node, messageId: 'platform' });
        }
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
  '**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
];

export default defineConfig(
  globalIgnores([
    'docs/research/**', // spike reference code, never built or linted
    'docs/design/**', // approved UI demo (visual reference with fake data), not product code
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
  // A disable directive that no longer suppresses anything fails `make lint`.
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
  // The zca-js, pino and database import bans. Flat config replaces (does not merge) a rule's
  // options when a later block sets the same rule, so every block that configures
  // @typescript-eslint/no-restricted-imports or no-restricted-syntax goes through importRules.
  { files: [ALL_FILES], rules: importRules({}) },
  { files: DB_DRIVER_DIRS, rules: importRules({ db: false }) },
  { files: ['apps/zalo-gateway/**'], rules: importRules({ zca: false }) },
  // The gateway block above replaces the earlier DB exemption; retain both allowances here.
  {
    files: ['apps/zalo-gateway/src/db/**', 'apps/zalo-gateway/src/session/db-credentials.test.ts'],
    rules: importRules({ zca: false, db: false }),
  },
  { files: ['packages/logger/**'], rules: importRules({ pino: false }) },
  // Registered for every file: the blocks below enable its rules on different file sets.
  {
    plugins: {
      spamkt: {
        rules: { 'db-private-modules': dbPrivateModules, 'no-test-doubles': noTestDoubles },
      },
    },
  },
  {
    files: [ALL_FILES],
    ignores: [`${PLATFORM_DB}/**`],
    rules: { 'spamkt/db-private-modules': ['error', { allowTestSupport: false }] },
  },
  {
    files: ['apps/api/src/modules/platform/**'],
    rules: { 'spamkt/db-private-modules': ['error', { allowPlatform: true }] },
  },
  {
    files: TEST_FILES,
    ignores: [`${PLATFORM_DB}/**`],
    rules: {
      'spamkt/db-private-modules': ['error', { allowTestSupport: true, allowPlatform: true }],
    },
  },
  // The FakeChannel test double: test files only.
  {
    files: [ALL_FILES],
    ignores: TEST_FILES,
    rules: { 'spamkt/no-test-doubles': 'error' },
  },
  // CLAUDE.md invariant 7: app and package source (every package runs inside an app) logs only
  // through @spamkt/logger: no console (global or module) and no raw stdout / stderr writes.
  // packages/logger is the one writer. An intended raw line carries its own
  // `// eslint-disable-next-line <rule> -- <reason>`, never a whole-file exemption.
  {
    files: ['apps/**', 'packages/**'],
    ignores: [...TEST_FILES, 'packages/logger/**'],
    plugins: { output },
    rules: {
      'no-console': 'error',
      'output/no-process-write': ['error', STD_WRITE],
      'output/no-console-module': ['error', ...CONSOLE_IMPORT],
    },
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
  {
    files: ['apps/**', 'packages/**'],
    ignores: [...TEST_FILES, ...CREDENTIALS_OWNERS],
    plugins: { credentials },
    rules: { 'credentials/no-credential-access': ['error', ...CREDENTIAL_ACCESS] },
  },
);
