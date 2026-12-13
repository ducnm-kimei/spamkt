#!/usr/bin/env python3
"""Explicit bounded live writer canary, isolated worktree, no publication.

Uses current working-tree workflow sources as an overlay (no commit required).
Keeps all evidence and worktree for inspection. Never touches existing lanes.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.artifacts import write_json
from jev.context import digest
from jev.controller import Controller
from jev.runtime import Runtime


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--live', action='store_true', required=True)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--parent', type=Path, default=Path('/tmp/opencode'))
    p.add_argument('--wake-case', type=Path, help='wake a case in an existing canary worktree')
    p.add_argument('--native-canary', action='store_true', help='two bounded native turns with explicit synthetic gap evidence')
    p.add_argument('--profiles', nargs='+', choices=['go_flash', 'go_glm53', 'claude_sonnet55', 'claude_opus55'],
                   default=['go_flash', 'go_glm53'], help='explicit profiles for this isolated live writer only')
    a = p.parse_args()
    os.umask(0o077)
    root = a.root.resolve()
    if a.wake_case:
        worktree = a.wake_case.resolve()
        reports = list((worktree/'.cook2').glob('JEV-DEMO-*/jev/demo-report.json'))
        if len(reports) != 1 or not worktree.name.startswith('spamkt-cook2-jev-demo-'):
            raise ValueError('not an isolated canary worktree')
        for relative in ('scripts/wfcoc', 'scripts/workflow-stable/oc-backend.sh'):
            source, dest = root/relative, worktree/relative
            if source.is_dir():
                shutil.copytree(source, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns('__pycache__'))
            else:
                shutil.copy2(source, dest)
        from jev.coordinator import wake
        if a.native_canary:
            original = Controller(worktree, reports[0].parent).read()['manifest']
            target = 'JEV-NATIVE-' + uuid.uuid4().hex[:10]
            manifest = {**original, 'target': target, 'plan_revision': 1,
                        'phases': [{**original['phases'][0], 'id': target+'a'}]}
            directory = worktree/'.cook2'/target/'jev'
            controller = Controller(worktree, directory)
            controller.register(manifest)
            write_json(directory/'config.json', {'schema_version': 1, 'mode': 'active', 'scopes': ['phase']})
            from jev.sessions import SessionRegistry
            registry = SessionRegistry(directory/'sessions', target)
            results = []
            for turn in range(2):
                chosen = controller.choose()
                controller.complete(chosen['job_id'], chosen['run_id'],
                                    {'outcome': 'failed', 'reason': 'SYNTHETIC native canary gap '+str(turn)+
                                     ': read-only diagnosis only, no writer or gate was executed.'})
                controller.choose()
                deadline = time.monotonic() + 200
                while time.monotonic() < deadline:
                    result = wake(worktree, directory, wait=30)
                    print(json.dumps(result), flush=True)
                    if result['status'] != 'running':
                        break
                results.append(result)
                write_json(directory/'native-report.json', {'synthetic_case': True, 'real_native_turns': results})
                if result.get('outcome') != 'succeeded':
                    return
                view = controller.read()
                case = view['case']
                controller.resolve_case(case['id'], 'retry', view['revision'])
                registry.park(case['id'], case['plan_revision'], case['id'])
            return
        deadline = time.monotonic() + 200
        while time.monotonic() < deadline:
            result = wake(worktree, reports[0].parent, wait=30)
            write_json(reports[0].parent/'native-report.json', result)
            print(json.dumps(result), flush=True)
            if result['status'] != 'running':
                return
        raise ValueError('native canary deadline reached; inspect supervised receipt')
    tag = uuid.uuid4().hex[:10]
    target = 'JEV-DEMO-' + tag
    worktree = a.parent / ('spamkt-cook2-' + target.lower())
    head = subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True).strip()
    subprocess.run(['git', '-C', str(root), 'worktree', 'add', '--detach', str(worktree), head], check=True)
    subprocess.run(['git', '-C', str(worktree), 'switch', '-c', 'cook2/'+target+'a'], check=True)
    # Copy only trusted workflow overlay, never app data, .env or authentication.
    for relative in ('scripts/wfcoc', 'scripts/workflow-stable/phase.sh', 'scripts/workflow-stable/oc-backend.sh'):
        source, dest = root / relative, worktree / relative
        if source.is_dir():
            shutil.copytree(source, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns('__pycache__'))
        else:
            shutil.copy2(source, dest)
    # Overlaid sources are tooling, not demo changes. The writer may change only
    # the demo note; record baseline overlay so footprint checking can distinguish it.
    directory = worktree / '.cook2' / target / 'jev'
    directory.mkdir(parents=True)
    baseline = subprocess.check_output(['git', '-C', str(worktree), 'diff', '--name-only'], text=True).splitlines()
    baseline += subprocess.check_output(['git', '-C', str(worktree), 'ls-files', '--others', '--exclude-standard'], text=True).splitlines()
    write_json(directory / 'overlay.json', {'paths': sorted(set(baseline)), 'source_head': head})
    note = 'docs/qa/jev-demo-' + tag + '.md'
    prompt = worktree / '.cook2' / target / ('prompt-' + target + 'a.md')
    prompt.write_text('Create ONLY ' + note + ' containing exactly:\n\n'
                      '# Jev isolated demo\n\nThis note was written by a real sandboxed model worker.\n\n'
                      'Do not modify any other file. No commit/push/gh/PR/merge, no application data, '
                      'no real services, no subagents. This is a documentation-only demo. '
                      'Read CLAUDE.md and verification-before-completion. Report the file you created.\n')
    phase = {'id': target+'a', 'branch': 'cook2/'+target+'a', 'base': head,
             'prompt': {'path': str(prompt.relative_to(worktree)), 'sha256': digest(prompt.read_bytes())},
             'allowed_paths': [note], 'acceptance': ['demo note matches approved content'],
             'title': 'docs: isolated Jev demo', 'complexity': 'low', 'risk': 'R0'}
    controller = Controller(worktree, directory)
    view = controller.register({'schema_version': 1, 'kind': 'task', 'target': target, 'plan_revision': 1,
                                'execution_authorized': False, 'semantic_approval': 'owner authorized small demo',
                                'requirements_hash': digest(prompt.read_bytes()), 'phases': [phase]})
    controller.authorize(view['manifest_hash'])
    write_json(directory / 'config.json', {'schema_version': 1, 'mode': 'active',
               'scopes': ['phase', 'code_model'], 'profiles': a.profiles, 'job_timeout_s': 300})
    write_json(directory / 'task-brief.json', {'task_id': target, 'goal': 'Create a single isolated documentation note',
               'acceptance': phase['acceptance'], 'allowed_paths': [note]})
    runtime = Runtime(worktree, directory)
    report = {'head': head, 'worktree': str(worktree), 'state_dir': str(directory), 'target': target,
              'boundaries': {'real': ['Supervisor', 'production executor', 'phase-wfcoc', 'sandboxed writer', 'light verify'],
                             'mocked': [], 'not_authorized': ['commit', 'push', 'PR', 'merge']}, 'ticks': []}
    out = directory / 'demo-report.json'
    print(json.dumps({'worktree': str(worktree), 'report': str(out)}), flush=True)
    deadline = time.monotonic() + 340
    while time.monotonic() < deadline:
        result = runtime.tick(wait=30)
        report['ticks'].append(result)
        write_json(out, report)
        print(json.dumps(result), flush=True)
        if result['status'] in ('needs_task_decision', 'needs_leader_decision', 'done', 'escalated'):
            break
    else:
        runtime.stop()
        report['timeout'] = True
    view = controller.read()
    report.update(status=view['status'], jobs=view['jobs'], coordinator_wakes=view['coordinator_wakes'],
                  note_exists=(worktree/note).is_file())
    # A second fresh Runtime proves the terminal/decision boundary is durable.
    report['restart_tick'] = Runtime(worktree, directory).tick(wait=1)
    write_json(out, report)
    print(json.dumps({'report': str(out), 'status': report['status'], 'note_exists': report['note_exists']}))


if __name__ == '__main__':
    main()
