import { execFileSync } from 'node:child_process';
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { isDirectRun } from './entry.js';
import * as mainModule from './main.js';

const { GATEWAY_MODE, gatewayReport, main } = mainModule;

const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

// tmpdir() is itself a symlink on macOS (/var → /private/var), like the case the guard must handle.
const scratch = mkdtempSync(join(tmpdir(), 'zalo-gateway-'));
const realModule = join(scratch, 'main.js');
writeFileSync(realModule, '');
writeFileSync(join(scratch, 'other.js'), '');
symlinkSync(realModule, join(scratch, 'link.js'));
symlinkSync(scratch, `${scratch}-dir`);
symlinkSync(entry, join(scratch, 'gateway.ts'));

afterAll(() => {
  rmSync(`${scratch}-dir`, { force: true });
  rmSync(scratch, { recursive: true, force: true });
});

// The dev loader (runtime.test.ts): main.ts imports ./entry.js, a `.js` specifier that plain type
// stripping cannot map to entry.ts. A non-zero exit or a hang makes execFileSync throw.
const LOADER = ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register'];
/**
 * Every source file `file` reaches through relative imports: static (single or multi-line, either
 * quote), side-effect, `export … from` and dynamic `import()`, with or without the `.js` extension.
 */
function sourceGraph(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const specifier = /\b(?:from|import)\s*\(?\s*(['"])(\.{1,2}\/[^'"]+)\1/g;
  for (const [, , spec] of readFileSync(file, 'utf8').matchAll(specifier)) {
    const base = join(dirname(file), spec!.replace(/\.js$/, ''));
    const found = [`${base}.ts`, join(base, 'index.ts'), base].find((f) => existsSync(f));
    if (found?.endsWith('.ts')) sourceGraph(found, seen);
  }
  return seen;
}

const runEntry = (path: string) =>
  execFileSync(process.execPath, ['--no-warnings', ...LOADER, path], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 60_000,
  });

describe('@spamkt/zalo-gateway skeleton', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has no side effects on import', async () => {
    const write = vi.spyOn(process.stdout, 'write');
    vi.resetModules();
    const mod = await import('./main.js');
    expect(mod.GATEWAY_MODE).toBe('inert');
    expect(write).not.toHaveBeenCalled();
  });

  it('reports an inert gateway that holds no Zalo session', () => {
    expect(gatewayReport()).toEqual({
      service: 'zalo-gateway',
      mode: GATEWAY_MODE,
      sessions: 0,
      message: expect.stringContaining('no Zalo session'),
    });
    // Never pretend to be online: session states are reported only once S0-10 holds real sessions.
    expect(JSON.stringify(gatewayReport())).not.toMatch(/connected|qr_required|connecting/i);
  });

  it('writes exactly one JSON line and exits with 0', () => {
    const lines: string[] = [];
    expect(main((line) => lines.push(line))).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith('\n')).toBe(true);
    expect(JSON.parse(lines[0] ?? '')).toEqual(gatewayReport());
  });

  it.each([
    ['the exact path', join(scratch, 'main.js'), true],
    ['the path without extension (node dist/main)', join(scratch, 'main'), true],
    ['a symlinked file', join(scratch, 'link.js'), true],
    ['a path through a symlinked directory', join(`${scratch}-dir`, 'main'), true],
    ['another file', join(scratch, 'other.js'), false],
    ['a missing file', join(scratch, 'missing.js'), false],
    ['no argv[1] (REPL, -e)', undefined, false],
  ])('isDirectRun: %s → %s', (_, argv1, expected) => {
    expect(isDirectRun(argv1, pathToFileURL(realModule).href)).toBe(expected);
  });

  it('keeps the entry guard out of main.ts: the session child never imports the inert main', () => {
    const graph = sourceGraph(fileURLToPath(new URL('./session/child.ts', import.meta.url)));
    expect(graph).toContain(fileURLToPath(new URL('./entry.ts', import.meta.url)));
    expect(graph).toContain(fileURLToPath(new URL('./session/worker.ts', import.meta.url))); // walked
    expect(graph).not.toContain(entry); // not directly, not through any other module
    expect(Object.keys(mainModule)).not.toContain('isDirectRun');
  });

  it.each([
    ['its own path', entry],
    ['a symlinked entry', join(scratch, 'gateway.ts')],
    ['a symlinked directory', join(`${scratch}-dir`, 'gateway.ts')],
  ])('runs as an executable via %s and exits cleanly', (_, path) => {
    const lines = runEntry(path).trim().split('\n');
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([gatewayReport()]);
  });
});

// CLAUDE.md invariant 5 / ADR 0001: only this workspace may depend on zca-js, pinned to exactly
// 2.2.0 (no range). S0-10 adds it; until then it is absent everywhere.
describe('zca-js dependency pin', () => {
  const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  const manifests = [
    'package.json',
    ...globSync('{packages,apps}/*/package.json', { cwd: repoRoot }),
  ];
  const cases = manifests.flatMap((manifest) => FIELDS.map((field) => [manifest, field] as const));

  it.each(cases)('%s %s', (manifest, field) => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, manifest), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    const version = pkg[field]?.['zca-js'];
    if (manifest === 'apps/zalo-gateway/package.json') {
      expect([undefined, '2.2.0']).toContain(version);
    } else {
      expect(version).toBeUndefined();
    }
  });

  it('finds this workspace among the manifests', () => {
    expect(manifests).toContain('apps/zalo-gateway/package.json');
  });
});
