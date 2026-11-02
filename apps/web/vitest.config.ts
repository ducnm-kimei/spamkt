// Web workspace additions to the root Vitest config (which extends this file). Next implements
// `import 'server-only'` in its compiler; outside Next, the marker resolves to Next's own empty
// build of it, so server modules (lib/i18n.server.ts) load in tests. `@/` imports resolve through
// tsconfig.json `paths`, as in Next. Component tests opt into jsdom per file with
// `// @vitest-environment jsdom`; the rest of the suite stays on node. test/setup.ts raises Testing
// Library's async-util timeout for loaded machines.
import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: { 'server-only': require.resolve('next/dist/compiled/server-only/empty.js') },
  },
  test: { setupFiles: ['./test/setup.ts'] },
});
