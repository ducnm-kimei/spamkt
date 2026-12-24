// Customer-web workspace additions to the root Vitest config. Next implements `import 'server-only'`
// in its compiler; outside Next, the marker resolves to Next's own empty build so server modules
// (lib/brand-info.server.ts) load in tests. `@/` imports resolve through tsconfig.json `paths`.
import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: { 'server-only': require.resolve('next/dist/compiled/server-only/empty.js') },
  },
});
