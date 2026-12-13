#!/usr/bin/env python3
"""Trusted, explicitly authorized one-PR live demo driver; always close, never merge."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

import sys
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.artifacts import write_json
from jev.context import digest
from jev.controller import Controller
from jev.executor import Executor
from jev.publication import review
from jev.runtime import Runtime


def reconcile_reviews(root, demo, directory, controller, state, phase):
    """Retry the rejected typed spec on the same closed PR; no publication grant."""
    if state['case']['job_id'] != phase['id']+':spec':
        raise ValueError('requires the rejected spec case')
    shutil.copytree(root/'scripts/wfcoc', demo/'scripts/wfcoc', dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('__pycache__'))
    file = directory/'publication-report.json'
    report = json.loads(file.read_text())
    controller.resolve_case(state['case']['id'], 'retry', state['revision'])
    runtime = Runtime(demo, directory)
    deadline = time.monotonic()+360
    while time.monotonic() < deadline:
        result = runtime.tick(wait=30)
        report.setdefault('post_close_review_ticks', []).append(result)
        write_json(file, report)
        print(json.dumps(result), flush=True)
        if result['status'] in ('needs_task_decision', 'escalated', 'done'):
            break
    state = controller.read()
    report['jobs_after_reconciliation'] = state['jobs']
    report['boundary'] = 'finish blocked: merging not authorized; task/sprint gates not executed'
    write_json(file, report)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--demo-root', required=True, type=Path)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--one-demo-pr-close', action='store_true')
    action.add_argument('--review-closed-pr', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    root, demo = args.root.resolve(), args.demo_root.resolve()
    states = list((demo/'.cook2').glob('JEV-DEMO-*/jev/state.json'))
    if len(states) != 1:
        raise ValueError('requires one existing demo state')
    directory = states[0].parent
    controller = Controller(demo, directory)
    state = controller.read()
    phase, = state['manifest']['phases']
    if args.review_closed_pr:
        reconcile_reviews(root, demo, directory, controller, state, phase)
        return
    note, = phase['allowed_paths']
    expected = b'# Jev isolated demo\n\nThis note was written by a real sandboxed model worker.\n'
    if (demo/note).read_bytes() != expected:
        raise ValueError('approved tiny demo content mismatch')
    executor = Executor(demo, directory)
    executor.preflight()
    if state['case']['evidence']['job_id'] != phase['id']+':ship':
        raise ValueError('requires the existing blocked ship case, never reruns writer')
    # Overlay only workflow tooling, never stage it or copy secrets/application data.
    shutil.copytree(root/'scripts/wfcoc', demo/'scripts/wfcoc', dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('__pycache__'))
    private = Path(tempfile.mkdtemp(prefix='jev-demo-publication-', dir='/tmp/opencode'))
    grant_file = private/'permission.json'
    write_json(grant_file, {'schema_version': 1, 'action': 'one_demo_pr_close_without_merge',
                           'target': state['manifest']['target'], 'manifest_hash': state['manifest_hash'],
                           'branch': phase['branch'], 'base_branch': 'feat/jev-controller-runtime',
                           'base_sha': phase['base'], 'files': {note: digest(expected)}})
    evidence = directory/'publication-report.json'
    report = {'authorization': 'one demo PR then close; no merge', 'ticks': [],
              'grant_file': str(grant_file), 'head_before': executor.git('rev-parse', 'HEAD')}

    def gh(*argv):
        return subprocess.check_output(['gh', *argv], cwd=demo, text=True).strip()

    # Capture all commits/diffs/status/tracking before committing anything.
    for name, argv in [('status', ['status', '--short']), ('diff', ['diff']),
                       ('staged', ['diff', '--cached']), ('log', ['log', '--oneline', '-10']),
                       ('included-commits', ['log', '--oneline', 'origin/feat/jev-controller-runtime..HEAD']),
                       ('base-diff', ['diff', 'origin/feat/jev-controller-runtime...HEAD']),
                       ('tracking', ['status', '-sb'])]:
        (private/(name+'.txt')).write_text(executor.git(*argv)+'\n')
    if json.loads(gh('pr', 'list', '--head', phase['branch'], '--state', 'all', '--json', 'number')):
        raise ValueError('a PR already exists: refusing to create another')
    try:
        controller.resolve_case(state['case']['id'], 'retry', state['revision'])
        runtime = Runtime(demo, directory, publication_file=grant_file)
        deadline = time.monotonic()+720
        while time.monotonic() < deadline:
            result = runtime.tick(wait=30)
            report['ticks'].append(result)
            write_json(evidence, report)
            print(json.dumps(result), flush=True)
            if result['status'] in ('needs_task_decision', 'escalated', 'done'):
                break
        else:
            raise ValueError('demo deadline reached; inspect supervised jobs')
        state = controller.read()
        shipped = state['jobs'][phase['id']+':ship'].get('receipt', {})
        report['jobs'] = state['jobs']
        if shipped.get('outcome') == 'success':
            # Additional pinned Opus review even though the R0 graph skips security.
            run = directory/'extra-security-review'
            run.mkdir()
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith(('COOK2_', 'COOK3_', 'WFC_'))
                   and k not in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE')}
            report['extra_opus_security'] = review(executor, state, phase, 'security', run, env)
            report['pr_before_close'] = json.loads(gh('pr', 'view', str(shipped['pr']), '--json',
                'number,url,state,mergedAt,headRefOid,baseRefName,files,statusCheckRollup'))
            checks = subprocess.run(['gh', 'pr', 'checks', str(shipped['pr'])], cwd=demo,
                                    text=True, capture_output=True)
            report['checks'] = {'exit_code': checks.returncode, 'stdout': checks.stdout, 'stderr': checks.stderr}
            report['boundary'] = 'finish blocked: merging not authorized; task/sprint gates not executed'
    except Exception as exc:
        report['error'] = str(exc)
        raise
    finally:
        # Reconcile by exact head branch even if create succeeded but response/receipt was lost.
        found = json.loads(gh('pr', 'list', '--head', phase['branch'], '--state', 'all', '--json', 'number,url,state'))
        report['matching_prs'] = found
        for pr in found:
            if pr['state'] == 'OPEN':
                gh('pr', 'close', str(pr['number']), '--comment',
                   'Đóng PR smoke test theo phạm vi chủ dự án đã duyệt. Không merge; xem bằng chứng review/check trong báo cáo demo.')
            facts = json.loads(gh('pr', 'view', str(pr['number']), '--json',
                                 'number,url,state,mergedAt,headRefOid,baseRefName,statusCheckRollup'))
            report['closed_pr'] = facts
            if facts['state'] != 'CLOSED' or facts['mergedAt'] is not None:
                report['close_error'] = 'PR is not closed/unmerged as required'
        write_json(evidence, report)
        print(json.dumps({'evidence': str(evidence), 'closed_pr': report.get('closed_pr'),
                          'error': report.get('error')}), flush=True)


if __name__ == '__main__':
    main()
