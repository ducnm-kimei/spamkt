#!/usr/bin/env python3
"""Isolated canary of the Jev RED checkpoint (issue #1931): test-only -> RED -> implementation -> GREEN, with REAL Docker.

It drives the real Controller and Executor.check_red/red_attestation on a scratch Vitest test in a THROWAWAY git worktree
and the Compose project you name, then proves the refusals (already green, syntax error, missing import, replayed
receipt, edited test) on the same path. No model is called: the writer stages are played by this script so the evidence
is exactly what a writer would leave in the tree. It never touches a live Jev target, never uses the `spamkt` Compose
project, and never calls Zalo.

  git worktree add --detach <scratch-worktree> <tooling-commit>
  python3 scripts/wfcoc/jev-red-canary.py --root <scratch-worktree> --project spa-canary-red \\
      [--postgres-port 55991 --redis-port 56991 --s3-port 58991 --zalo-port 58992]
  (afterwards: COMPOSE_PROJECT_NAME=spa-canary-red docker compose down -v, then remove the scratch worktree)
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile
sys.dont_write_bytecode = True   # trusted helper: never trust or write bytecode kept beside writer-reachable sources
sys.pycache_prefix = '/dev/null'  # every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))
from jev import production, red  # noqa: E402
from jev.context import digest  # noqa: E402
from jev.controller import Controller  # noqa: E402
from jev.executor import Executor  # noqa: E402

STUB = "export function clamp(value: number, low: number, high: number): number {\n  return value;\n}\n"
FIXED = ("export function clamp(value: number, low: number, high: number): number {\n"
         "  return Math.min(Math.max(value, low), high);\n}\n")
REAL_TEST = ("import { describe, expect, it } from 'vitest';\nimport { clamp } from './%(m)s';\n\n"
             "describe('clamp', () => {\n  it('clamps above the upper bound', () => {\n    expect(clamp(15, 0, 10)).toBe(10);\n  });\n"
             "  it('keeps a value in range', () => {\n    expect(clamp(5, 0, 10)).toBe(5);\n  });\n});\n")
GREEN_TEST = ("import { expect, it } from 'vitest';\nimport { clamp } from './%(m)s';\n\n"
              "it('clamps above the upper bound already', () => {\n  expect(clamp(5, 0, 10)).toBe(5);\n});\n")
SYNTAX_TEST = "import { it } from 'vitest';\nit('clamps above the upper bound', () => {\n  expect(((1);\n});\n"
IMPORT_TEST = ("import { expect, it } from 'vitest';\nimport { nothing } from './does-not-exist-%(m)s';\n\n"
               "it('clamps above the upper bound', () => {\n  expect(nothing).toBe(1);\n});\n")
SKIP_TEST = ("import { expect, it } from 'vitest';\nimport { clamp } from './%(m)s';\n\n"
             "it('clamps above the upper bound', { skip: true }, () => {\n  expect(clamp(15, 0, 10)).toBe(10);\n});\n")


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), '-c', 'user.name=canary', '-c', 'user.email=canary@example.invalid', *args],
                          check=True, capture_output=True, text=True).stdout.strip()


class Canary:
    def __init__(self, root, project, ports):
        self.root, self.project = root, project
        token = digest(str(root).encode())[:8]
        self.module, self.test = 'zz-red-canary-%s' % token, 'packages/shared/src/zz-red-canary-%s.test.ts' % token
        self.module_path = root / 'packages/shared/src' / (self.module + '.ts')
        self.env = {**production.helper_env('S99-01', root), 'COMPOSE_PROJECT_NAME': project,
                    'POSTGRES_HOST_PORT': str(ports[0]), 'REDIS_HOST_PORT': str(ports[1]), 'S3_HOST_PORT': str(ports[2]),
                    'ZALO_HOST_PORT': str(ports[3])}
        self.tmp = Path(tempfile.mkdtemp(prefix='canary-state-'))
        self.module_path.write_text(STUB)
        (root / 'prompt-canary.md').write_text('canary prompt')
        git(root, 'add', '-A')
        git(root, 'commit', '-qm', 'canary: existing source, behavior still missing')
        self.base = git(root, 'rev-parse', 'HEAD')
        git(root, 'checkout', '-q', '-B', 'cook2/S99-01a')
        self.phase = {'id': 'S99-01a', 'branch': 'cook2/S99-01a', 'base': self.base,
                      'red': {'tests': [self.test], 'expect': ['clamps above']},
                      'prompt': {'path': 'prompt-canary.md', 'sha256': digest(b'canary prompt')}, 'inputs': [],
                      'allowed_paths': ['packages/shared/src/'], 'acceptance': ['clamp clamps'], 'title': 'canary',
                      'complexity': 'low', 'risk': 'R1'}
        self.steps = []

    def note(self, name, **facts):
        self.steps.append({'step': name, **facts})
        print(json.dumps(self.steps[-1]), flush=True)

    def lane(self, name):
        """A fresh authorized task controller + executor, as a lane would have."""
        directory = self.tmp / name / 'jev'
        controller = Controller(self.root, directory)
        controller.register({'schema_version': 1, 'kind': 'task', 'target': 'S99-01', 'plan_revision': 1,
                             'execution_authorized': True, 'semantic_approval': 'canary',
                             'requirements_hash': 'a' * 64, 'phases': [self.phase]})
        return controller, Executor(self.root, directory), directory

    def test_only_stage(self, controller, executor, directory, body):
        """Play the test-only writer: leave `body` in the tree and let the executor build the real receipt."""
        (self.root / self.test).write_text(body % {'m': self.module, 'token': self.module})
        job = controller.choose()
        assert job['job_id'] == 'S99-01a:red_write', job
        run = directory / 'jobs' / job['run_id']
        run.mkdir(parents=True)
        (run / 'context.json').write_text('{}')
        snap = sorted(executor.snapshot(self.base))
        receipt = executor.red_write_receipt(self.phase, run, self.base, snap, snap, 'VERIFY: pass after canary')
        state = controller.complete(job['job_id'], job['run_id'], receipt)
        assert state['jobs']['S99-01a:red_write']['status'] == 'done', state['jobs']['S99-01a:red_write']
        assert 'S99-01a:write' not in state['ready']

    def red_check(self, controller, executor, directory):
        job = controller.choose()
        assert job['job_id'] == 'S99-01a:red_check', job
        run = directory / 'jobs' / job['run_id']
        run.mkdir(parents=True)
        view = controller.read()
        try:
            receipt = executor.check_red(view, view['jobs'][job['job_id']], view['manifest']['phases'][0], run, self.env)
        except ValueError as exc:
            controller.complete(job['job_id'], job['run_id'], {'outcome': 'failed', 'reason': str(exc)})
            return None, str(exc), job
        state = controller.complete(job['job_id'], job['run_id'], receipt)
        return receipt, state, job

    def refused(self, label, body):
        controller, executor, directory = self.lane('refuse-' + label)
        self.test_only_stage(controller, executor, directory, body)
        receipt, reason, _ = self.red_check(controller, executor, directory)
        state = controller.read()
        assert receipt is None, '%s must be refused' % label
        assert state['jobs']['S99-01a:red_check']['status'] == 'needs_decision'
        assert 'S99-01a:write' not in state['ready'], 'implementation became ready after a refused RED'
        self.note('refused:' + label, accepted=False, implementation_ready=False, reason=reason[:160])
        (self.root / self.test).unlink()

    def run(self):
        for label, body in (('green-already-passing', GREEN_TEST), ('syntax-error', SYNTAX_TEST),
                            ('missing-import', IMPORT_TEST), ('skipped-test', SKIP_TEST)):
            self.refused(label, body)
        controller, executor, directory = self.lane('main')
        self.test_only_stage(controller, executor, directory, REAL_TEST)
        receipt, state, job = self.red_check(controller, executor, directory)
        assert receipt, 'the genuine RED must be accepted: ' + str(state)
        assert state['jobs']['S99-01a:red_check']['status'] == 'done'
        assert 'S99-01a:write' in state['ready']
        self.note('red-accepted', exit_code=receipt['exit_code'], failed=[f['name'] for f in receipt['failed_tests']],
                  collected=receipt['collected'], head=receipt['head_sha'][:12], snapshot=receipt['snapshot_sha256'][:12],
                  log_sha256=receipt['log_sha256'], report_sha256=receipt['report_sha256'], compose_project=receipt['compose_project'])
        # Replay: the very same receipt offered to another lane's red_check is refused.
        other, other_exec, other_dir = self.lane('replay')
        self.test_only_stage(other, other_exec, other_dir, REAL_TEST)
        replay = other.choose()
        refused = other.complete(replay['job_id'], replay['run_id'], receipt)
        assert refused['jobs']['S99-01a:red_check']['status'] == 'needs_decision'
        self.note('refused:replayed-receipt', accepted=False)
        # An edited test is detected before and after the implementation.
        original = (self.root / self.test).read_text()
        (self.root / self.test).write_text(original.replace('toBe(10)', 'toBe(15)'))
        try:
            executor.red_attestation(controller.read(), self.phase)
        except ValueError as exc:
            self.note('refused:edited-red-test', accepted=False, reason=str(exc))
        else:
            raise SystemExit('canary FAILED: an edited RED test was not detected')
        (self.root / self.test).write_text(original)
        # Implementation: only now.
        write = controller.choose()
        assert write['job_id'] == 'S99-01a:write', write
        attested = executor.red_attestation(controller.read(), self.phase)
        self.module_path.write_text(FIXED)
        assert executor.red_attestation(controller.read(), self.phase) == attested
        after = controller.complete(write['job_id'], write['run_id'], {
            'outcome': 'success', 'head_sha': git(self.root, 'rev-parse', 'HEAD'), 'verified_light': True,
            'changed_files': sorted(executor.footprint(self.phase, self.base)), 'red': attested})
        assert after['jobs']['S99-01a:write']['status'] == 'done' and 'S99-01a:ship' in after['ready']
        self.note('implementation-accepted', ship_ready=True)
        # GREEN: the same fixed command, the same files, now passing.
        report = self.root / red.report_path('f' * 32)
        report.parent.mkdir(parents=True, exist_ok=True)
        report.unlink(missing_ok=True)
        log = self.tmp / 'green.log'
        code = executor.run_red(red.argv(self.phase['red'], 'f' * 32), self.env, log)
        verdict = red.evaluate(self.phase['red'], report.read_text(), code)
        assert code == 0 and verdict['reason'] == 'green', (code, verdict)
        parsed = json.loads(report.read_text())
        assert parsed['numFailedTests'] == 0 and parsed['numPassedTests'] == 2, parsed
        self.note('green-after-implementation', exit_code=code, passed=parsed['numPassedTests'], failed=parsed['numFailedTests'])
        return self.steps


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--project', required=True)
    for port, default in (('postgres', 55991), ('redis', 56991), ('s3', 58991), ('zalo', 58992)):
        parser.add_argument('--%s-port' % port, type=int, default=default)
    args = parser.parse_args()
    root = args.root.resolve()
    if args.project.lower() == 'spamkt' or not args.project.startswith('spa-canary'):
        raise SystemExit('refusing: the canary needs its own Compose project named spa-canary-*, never the dev stack')
    if not (root / '.git').is_file() or not (root / 'Makefile').is_file():
        raise SystemExit('refusing: --root must be a linked scratch worktree of the repository')
    if git(root, 'status', '--porcelain'):
        raise SystemExit('refusing: the scratch worktree must be clean')
    steps = Canary(root, args.project, (args.postgres_port, args.redis_port, args.s3_port, args.zalo_port)).run()
    print(json.dumps({'canary': 'ok', 'steps': len(steps)}))


if __name__ == '__main__':
    main()
