// Extended by the root vitest.config.ts for the @spamkt/api project. Nest's class-based dependency
// injection, pipes and @nestjs/swagger read `design:*` decorator metadata, which Vite's default
// transform does not emit; SWC does (from tsconfig: experimentalDecorators + emitDecoratorMetadata).
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
});
