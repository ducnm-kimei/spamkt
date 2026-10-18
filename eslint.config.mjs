// Shared ESLint flat config for every workspace (run from the repo root by `make lint`).
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// CLAUDE.md invariant 5 / ADR 0001: only apps/zalo-gateway may talk to zca-js.
const ZCA_MESSAGE =
  'zca-js may only be imported in apps/zalo-gateway (ADR 0001). Use the MessagingChannel interface instead.';
const ZCA_SOURCE = '/^zca-js(\\u002F|$)/';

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
  {
    languageOptions: { globals: globals.node },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'zca-js', message: ZCA_MESSAGE }],
          patterns: [{ group: ['zca-js/*'], message: ZCA_MESSAGE }],
        },
      ],
      // Dynamic import() and require() bypass no-restricted-imports.
      'no-restricted-syntax': [
        'error',
        { selector: `ImportExpression[source.value=${ZCA_SOURCE}]`, message: ZCA_MESSAGE },
        {
          selector: `CallExpression[callee.name='require'][arguments.0.value=${ZCA_SOURCE}]`,
          message: ZCA_MESSAGE,
        },
      ],
    },
  },
  {
    files: ['apps/zalo-gateway/**'],
    rules: { 'no-restricted-imports': 'off', 'no-restricted-syntax': 'off' },
  },
);
