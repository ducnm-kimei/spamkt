// Entry-point guard shared by the executables (main.ts, session/child.ts): each runs only when
// executed directly, so importing it has no side effects. The child must not import main.ts.
import { realpathSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * True when `argv1` (process.argv[1]) names the module at `moduleUrl`. Node realpath-resolves the
 * entry for import.meta.url and lets `node dist/main` omit the extension, so compare real paths and
 * also try the module's own extension. Otherwise the guard is silently false and nothing runs.
 */
export function isDirectRun(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined) return false;
  const self = realpathSync(fileURLToPath(moduleUrl));
  return [argv1, `${argv1}${extname(self)}`].some((candidate) => {
    try {
      return realpathSync(candidate) === self;
    } catch {
      return false; // no such file: not this module
    }
  });
}
