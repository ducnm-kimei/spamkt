// A client component must never pull lib/i18n.server (server-only) into the browser bundle: it fails
// `next build`, which vitest and eslint do not catch. This walks the import graph from every
// 'use client' file and fails on the first path that reaches it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const SOURCE_DIRS = ['app', 'components', 'lib'];
const SERVER_ONLY = join(ROOT, 'lib', 'i18n.server.ts');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : walk(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

const EXTENSIONS = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith('@/')
    ? join(ROOT, spec.slice(2))
    : spec.startsWith('.')
      ? resolve(dirname(from), spec)
      : null;
  if (base === null) return null;
  for (const ext of ['', ...EXTENSIONS]) {
    try {
      if (statSync(base + ext).isFile()) return base + ext;
    } catch {
      // try the next extension
    }
  }
  return null;
}

const importsOf = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)]
    .map((m) => resolveImport(file, m[1]!))
    .filter((p): p is string => p !== null);

describe('client/server boundary', () => {
  it('no client component reaches lib/i18n.server through its imports', () => {
    const files = SOURCE_DIRS.flatMap((d) => walk(join(ROOT, d)));
    const clients = files.filter((f) => /^\s*['"]use client['"]/m.test(readFileSync(f, 'utf8')));
    expect(clients.length).toBeGreaterThan(10);
    for (const entry of clients) {
      const seen = new Set<string>();
      const stack: string[][] = [[entry]];
      while (stack.length > 0) {
        const path = stack.pop()!;
        const file = path[path.length - 1]!;
        if (seen.has(file)) continue;
        seen.add(file);
        if (file === SERVER_ONLY) {
          throw new Error(
            `client bundle reaches i18n.server: ${path.map((p) => p.replace(ROOT, '')).join(' -> ')}`,
          );
        }
        for (const next of importsOf(file)) stack.push([...path, next]);
      }
    }
  });
});
