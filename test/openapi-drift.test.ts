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

// Git (here and in the script under test) must only see the throwaway repository: no inherited
// GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE (set when tests run from a git hook), no user or system config.
const gitEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'drift-test',
  GIT_AUTHOR_EMAIL: 'drift-test@example.invalid',
  GIT_COMMITTER_NAME: 'drift-test',
  GIT_COMMITTER_EMAIL: 'drift-test@example.invalid',
};

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

describe('check-generated-api.sh', () => {
  let dir: string;
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const check = (...files: string[]) =>
    spawnSync('sh', [script, ...files], { cwd: dir, env: gitEnv, encoding: 'utf8' });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gen-drift-'));
    git(dir, 'init', '-q');
    write(SPEC, '{"openapi":"3.0.0"}\n');
    write(CLIENT, 'export interface paths {}\n');
    write('.gitignore', 'ignored/\n');
    write('README.md', 'readme\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'init');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('passes when the regenerated files match the commit', () => {
    write('ignored/cache.json', '{}\n');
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

  it('compares with HEAD, not the index: a staged but uncommitted output still fails', () => {
    write(SPEC, '{"openapi":"3.0.0","paths":{}}\n');
    git(dir, 'add', SPEC);
    const r = check(SPEC, CLIENT);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${SPEC} is out of date`);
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

  it('fails on an output that is not in HEAD, even when staged', () => {
    git(dir, 'rm', '-q', '--cached', SPEC);
    git(dir, 'commit', '-qm', 'drop spec');
    git(dir, 'add', SPEC);
    const r = check(SPEC, CLIENT);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${SPEC} is not committed`);
    expect(check('apps/api/missing.json').stderr).toContain(
      'apps/api/missing.json is not committed',
    );
  });

  it('fails on any new untracked file and lists it', () => {
    write('packages/shared/src/generated/new.ts', 'export {};\n');
    const r = check(SPEC, CLIENT);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('?? packages/shared/src/generated/new.ts');
    expect(r.stderr).toContain('changed or untracked');
  });

  it('fails on a change to any other committed file and lists it', () => {
    write('README.md', 'changed by a generator\n');
    const r = check(SPEC, CLIENT);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(' M README.md');
  });

  it('refuses to run without files or outside a repository with a commit', () => {
    expect(check().status).toBe(2);
    const empty = mkdtempSync(join(tmpdir(), 'gen-drift-empty-'));
    try {
      git(empty, 'init', '-q');
      const r = spawnSync('sh', [script, SPEC], { cwd: empty, env: gitEnv, encoding: 'utf8' });
      expect(r.status).toBe(2);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('drift gate wiring', () => {
  const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8');
  const makefile = read('Makefile');

  it('make gen runs every workspace gen script in one dependency-free tools container', () => {
    expect(makefile).toMatch(
      /^TOOLS_NODEPS := \$\(COMPOSE\) run --rm --no-deps \$\(TOOLS_BUILD\) tools$/m,
    );
    expect(makefile).toMatch(/^GEN_CMD := npm run gen --workspaces --if-present$/m);
    expect(makefile).toMatch(/^gen: .*\n\t\$\(TOOLS_NODEPS\) sh -ec '\$\(GEN_CMD\)'$/m);
    expect(makefile).toMatch(
      /^GENERATED_API := apps\/api\/openapi\.json apps\/web\/lib\/api\/schema\.d\.ts apps\/customer-web\/lib\/api\/schema\.d\.ts$/m,
    );
  });

  it('make gen-check generates and checks in the same tools container', () => {
    expect(makefile).toMatch(
      /^gen-check: .*\n\t\$\(TOOLS_NODEPS\) sh -ec '\$\(GEN_CMD\); scripts\/check-generated-api\.sh \$\(GENERATED_API\)'$/m,
    );
  });

  it('npm runs the api gen script before the web one', () => {
    // npm orders workspaces by package.json pattern, then by path within a pattern.
    const { workspaces } = JSON.parse(read('package.json')) as { workspaces: string[] };
    expect(workspaces).toEqual(['packages/*', 'apps/*']);
    expect('apps/api'.localeCompare('apps/web', 'en')).toBeLessThan(0);
    expect('apps/api'.localeCompare('apps/customer-web', 'en')).toBeLessThan(0);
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
