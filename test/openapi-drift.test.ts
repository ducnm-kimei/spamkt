// Regression tests for the generated API drift gate (S0-05): scripts/check-generated-api.sh against a
// throwaway git repository, plus the wiring that makes CI run it (Makefile, ci.yml, risk classifier).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const script = join(repoRoot, 'scripts/check-generated-api.sh');
const SPEC = 'apps/api/openapi.json';
const CLIENT = 'apps/web/lib/api/schema.d.ts';

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

describe('check-generated-api.sh', () => {
  let dir: string;
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const check = (...files: string[]) =>
    spawnSync('sh', [script, ...files], { cwd: dir, encoding: 'utf8' });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gen-drift-'));
    git(dir, 'init', '-q');
    write(SPEC, '{"openapi":"3.0.0"}\n');
    write(CLIENT, 'export interface paths {}\n');
    git(dir, 'add', '.');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('passes when the regenerated files match the commit', () => {
    const r = check(SPEC, CLIENT);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('fails on a stale spec and names make gen', () => {
    write(SPEC, '{"openapi":"3.0.0","paths":{}}\n');
    const r = check(SPEC, CLIENT);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${SPEC} is out of date. Run make gen`);
  });

  it('fails on a stale client even when the spec is current', () => {
    write(CLIENT, 'export interface paths { "/healthz": never }\n');
    const r = check(SPEC, CLIENT);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${CLIENT} is out of date`);
    expect(r.stderr).not.toContain(`${SPEC} is out of date`);
  });

  it('fails when a committed output is missing after generation', () => {
    unlinkSync(join(dir, CLIENT));
    expect(check(SPEC, CLIENT).status).toBe(1);
  });

  it('fails on an untracked or never-committed output', () => {
    git(dir, 'rm', '-q', '--cached', SPEC);
    const r = check(SPEC, CLIENT);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${SPEC} is not committed`);
    expect(check('apps/api/missing.json').status).toBe(1);
  });

  it('refuses to run without files', () => {
    expect(check().status).toBe(2);
  });
});

describe('drift gate wiring', () => {
  const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8');

  it('make gen runs the API spec, then the web client, failing fast and without dependencies', () => {
    const recipe = /^gen:.*\n\t(.+)$/m.exec(read('Makefile'))?.[1] ?? '';
    expect(recipe).toContain('--no-deps');
    expect(recipe).toMatch(/sh -ec '.*'/);
    const api = recipe.indexOf('npm run gen -w @spamkt/api');
    expect(api).toBeGreaterThan(-1);
    expect(recipe.indexOf('npm run gen -w @spamkt/web')).toBeGreaterThan(api);
    expect(recipe).not.toContain('--workspaces');
    expect(read('Makefile')).toMatch(
      /^GENERATED_API := apps\/api\/openapi\.json apps\/web\/lib\/api\/schema\.d\.ts$/m,
    );
    expect(read('Makefile')).toMatch(
      /^gen-check: gen .*\n\tscripts\/check-generated-api\.sh \$\(GENERATED_API\)$/m,
    );
  });

  it('CI runs the drift gate in the backend job before lint and tests', () => {
    const ci = read('.github/workflows/ci.yml');
    const backend = ci.slice(ci.indexOf('\n  backend:'), ci.indexOf('\n  web:'));
    const gate = backend.indexOf('run: make gen-check');
    expect(gate).toBeGreaterThan(-1);
    expect(backend.indexOf('run: make lint')).toBeGreaterThan(gate);
    expect(backend.indexOf('run: make test')).toBeGreaterThan(gate);
  });

  it('the risk classifier treats exactly apps/api/openapi.json as generated', () => {
    const source = /^GENERATED = re\.compile\(r"(.+)"\)$/m.exec(read('.github/scripts/pr_risk.py'));
    const generated = new RegExp(source?.[1] ?? '(?!)');
    expect(generated.test(SPEC)).toBe(true);
    expect(generated.test(CLIENT)).toBe(true);
    for (const path of [
      'apps/api/openapi.json.bak',
      'apps/api/src/openapi.json',
      'apps/api/src/platform/openapi/document.ts',
      'packages/shared/openapi.json',
    ]) {
      expect(generated.test(path), path).toBe(false);
    }
  });
});
