// Extended by the root vitest.config.ts for the @spamkt/api project. Nest's class-based dependency
// injection, pipes and @nestjs/swagger read `design:*` decorator metadata, which Vite's default
// transform does not emit; SWC does (from tsconfig: experimentalDecorators + emitDecoratorMetadata).
// S3-20g: both @spamkt/api projects (normal and :serial) extend this file, so both get the log tee
// (test/setup/log-tee.ts: a no-op unless TEST_LOG_DIR is set; make test sets it, then scans).
import { fileURLToPath } from 'node:url';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    setupFiles: [fileURLToPath(new URL('./test/setup/log-tee.ts', import.meta.url))],
  },
});
