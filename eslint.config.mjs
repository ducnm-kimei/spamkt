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

const ENV_MESSAGE =
  'Read configuration through apps/api/src/platform/config (loadApiConfig / API_CONFIG), not process.env.';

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
