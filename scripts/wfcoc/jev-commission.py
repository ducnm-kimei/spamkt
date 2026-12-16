#!/usr/bin/env python3
"""Leader commissioning of a sprint to Jev (owner decision 14/12/2026), deterministic where it can be.

  commission --root . --target S11 [--tasks S11-01,S11-02] --footprint S11-01=apps/zalo-gateway/,packages/shared/src/
      Builds the sprint manifest from docs/plan/tasks/<S>.md: each task's brief is its own "## <id>:" section (written to
      .cook2/<S>/jev/briefs/<id>.md, hash-bound), complexity/risk/dependencies come from the task table, the footprint is
      the leader's (paths or directories ending in '/'). Only `todo` tasks; --tasks narrows the set. Registers it unauthorized:
      Jev then brainstorms, plans and checks each task. When the set is a subset of the sprint's open tasks, the sprint gate is
      held (hold-sprint-gate): a partial sprint must never close the sprint.
  authorize --root . --target S11 --hash <batch hash from the runner prompt>
      Authorizes exactly the checked plan batch the leader read; a batch that changed since is refused as stale.
  (commission also takes --red-tasks S11-03: those tasks opt in to the controller RED checkpoint, issue #1931)
  amend --root . --target S11 --task S11-03 --brief-file new.md --expect-revision N --expect-manifest-hash H
        --expect-plan-revision R --expect-brief-sha B --reason "..." --owner-decision "..." [--red-checkpoint]
      Pre-spawn amendment of ONE commissioned task (issue #1931): the complete new brief is stored content-addressed and
      bound to the revision/hashes the leader read; that task's brainstorm, plan and independent plan check are invalidated
      (history, receipts and every attempt/repair counter are kept), authorization is cleared and must be given again for the
      hash of the re-checked plans. Refused when stale, under an active job, or once the task has spawned.
"""
import argparse
import json
from pathlib import Path
import re
import sys
import time
sys.dont_write_bytecode = True   # trusted helper: never trust or write bytecode beside writer-reachable sources
sys.pycache_prefix = '/dev/null'  # every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))
from jev.context import digest  # noqa: E402
from jev.controller import Controller  # noqa: E402
from jev.state import Conflict  # noqa: E402
from jev.manifest import ID, relative  # noqa: E402

COMPLEXITY = {'thấp': 'low', 'trung bình': 'medium', 'cao': 'high', 'low': 'low', 'medium': 'medium', 'high': 'high'}
HOLD = 'hold-sprint-gate'


def table(text, sprint):
    rows = {}
    for line in text.splitlines():
        cells = [c.strip() for c in line.strip().strip('|').split('|')]
        if len(cells) >= 7 and re.fullmatch(re.escape(sprint) + r'-\d+[a-z]?', cells[0]):
            rows[cells[0]] = {'depends': re.findall(re.escape(sprint) + r'-\d+[a-z]?', cells[2]),
                              'risk': cells[-3], 'complexity': COMPLEXITY.get(cells[-2].lower()),
                              'status': cells[-1].lower()}
    return rows


def section(text, task):
    match = re.search(r'^## %s:.*?(?=^## |\Z)' % re.escape(task), text, re.S | re.M)
    if not match:
        raise ValueError('no "## %s:" section in the sprint task file' % task)
    return match.group(0).strip() + '\n'


def footprints(values):
    result = {}
    for value in values:
        task, _, paths = value.partition('=')
        result[task] = [relative(p) for p in filter(None, paths.split(','))]
    return result


def commission(root, sprint, tasks, footprint, max_lanes, red=()):
    source = root / 'docs/plan/tasks' / (sprint + '.md')
    text = source.read_text(encoding='utf-8')
    rows = table(text, sprint)
    open_tasks = [t for t, r in rows.items() if r['status'] == 'todo']
    chosen = tasks or open_tasks
    unknown = [t for t in chosen if t not in rows]
    if unknown or not chosen:
        raise ValueError('unknown or no tasks to commission: %s' % (', '.join(unknown) or 'none open'))
    if any(rows[t]['status'] != 'todo' for t in chosen):
        raise ValueError('only todo tasks can be commissioned: ' + ', '.join(t for t in chosen if rows[t]['status'] != 'todo'))
    blocked = ['%s needs %s' % (t, d) for t in chosen for d in rows[t]['depends']
               if d in rows and d not in chosen and not rows[d]['status'].startswith('done')]
    if blocked:
        raise ValueError('a commissioned task depends on an open task of this sprint that is not commissioned: '
                         + '; '.join(blocked))
    unknown_red = sorted(set(red) - set(chosen))
    if unknown_red:
        raise ValueError('--red-tasks names tasks that are not commissioned: ' + ', '.join(unknown_red))
    missing = [t for t in chosen if not footprint.get(t)]
    if missing:
        raise ValueError('the leader must declare a footprint for: ' + ', '.join(missing))
    directory = root / '.cook2' / sprint / 'jev'
    entries = []
    for task in chosen:
        row = rows[task]
        if row['risk'] not in ('R0', 'R1', 'R2', 'R3') or not row['complexity']:
            raise ValueError('task table lacks risk/complexity for ' + task)
        brief = directory / 'briefs' / (task + '.md')
        brief.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        body = section(text, task).encode('utf-8')
        brief.write_bytes(body)
        entries.append({'id': task, 'depends': [d for d in row['depends'] if d in chosen],
                        'brief': {'path': str(brief.relative_to(root)), 'sha256': digest(body)},
                        'complexity': row['complexity'], 'risk': row['risk'], 'footprint': footprint[task],
                        **({'red_checkpoint': True} if task in red else {})})
    manifest = {'schema_version': 1, 'kind': 'sprint', 'target': sprint, 'plan_revision': 1,
                'execution_authorized': False, 'merge_mode': 'auto', 'max_lanes': max_lanes,
                'semantic_approval': 'leader commission %s from docs/plan/tasks/%s.md: %s'
                                     % (time.strftime('%Y-%m-%d'), sprint, ', '.join(chosen)),
                'requirements_hash': digest(source.read_bytes()), 'tasks': entries}
    hold = directory / HOLD   # written BEFORE registration: a crash in between must never leave the gate unheld
    if (directory / 'state.json').exists():
        raise ValueError('sprint %s is already commissioned to Jev' % sprint)
    if set(chosen) != set(open_tasks):
        hold.write_text('partial commission: %s of %s\n' % (', '.join(chosen), ', '.join(open_tasks)))
    view = Controller(root, directory).register(manifest)
    if set(chosen) == set(open_tasks) and hold.exists():
        hold.unlink()
    return {'target': sprint, 'tasks': chosen, 'held_sprint_gate': hold.exists(), 'manifest_hash': view['manifest_hash']}


def authorize(root, sprint, plan_hash):
    """Authorizes exactly the plan batch the leader read (the hash the runner put in its prompt); a changed batch is stale."""
    directory = root / '.cook2' / sprint / 'jev'
    view = Controller(root, directory).authorize(plan_hash)
    return {'target': sprint, 'authorized': view['manifest']['execution_authorized']}


def amend(root, sprint, args):
    from jev.amend import amend_task
    request = {'schema_version': 1, 'task': args.task, 'base_state_revision': args.expect_revision,
               'base_manifest_hash': args.expect_manifest_hash, 'base_plan_revision': args.expect_plan_revision,
               'base_brief_sha256': args.expect_brief_sha, 'reason': args.reason,
               'owner_decision': args.owner_decision, 'brief': Path(args.brief_file).read_text(encoding='utf-8')}
    if args.red_checkpoint:
        request['red_checkpoint'] = True
    view = amend_task(Controller(root, root / '.cook2' / sprint / 'jev'), request)
    record = view['amendments'][-1]
    return {'target': sprint, 'task': args.task, 'amendment': record['id'], 'plan_revision': view['manifest']['plan_revision'],
            'manifest_hash': view['manifest_hash'], 'brief_sha256': record['new_brief']['sha256'],
            'state_revision': view['revision'], 'authorized': False,
            'held_sprint_gate': (root / '.cook2' / sprint / 'jev' / HOLD).exists()}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('command', choices=('commission', 'authorize', 'amend'))
    parser.add_argument('--task', default='')
    parser.add_argument('--brief-file')
    parser.add_argument('--expect-revision', type=int)
    parser.add_argument('--expect-manifest-hash', default='')
    parser.add_argument('--expect-plan-revision', type=int)
    parser.add_argument('--expect-brief-sha', default='')
    parser.add_argument('--reason', default='')
    parser.add_argument('--owner-decision', default='')
    parser.add_argument('--red-checkpoint', action='store_true', help='amend: opt the task in to the RED checkpoint')
    parser.add_argument('--red-tasks', default='', help='commission: comma list of tasks that opt in to the RED checkpoint')
    parser.add_argument('--root', type=Path, default=Path('.'))
    parser.add_argument('--target', required=True)
    parser.add_argument('--tasks', default='')
    parser.add_argument('--footprint', action='append', default=[])
    parser.add_argument('--max-lanes', type=int, default=3)
    parser.add_argument('--hash', default='')
    args = parser.parse_args()
    if not re.fullmatch(r'S\d+', args.target) or not ID.fullmatch(args.target):
        raise ValueError('target must be a sprint id like S11')
    root = args.root.resolve()
    if args.command == 'commission':
        tasks = [t for t in args.tasks.split(',') if t]
        result = commission(root, args.target, tasks, footprints(args.footprint), args.max_lanes,
                            [t for t in args.red_tasks.split(',') if t])
    elif args.command == 'amend':
        if (not args.task or not args.brief_file or args.expect_revision is None or args.expect_plan_revision is None):
            raise ValueError('amend needs --task, --brief-file, --expect-revision, --expect-manifest-hash, '
                             '--expect-plan-revision, --expect-brief-sha, --reason and --owner-decision')
        result = amend(root, args.target, args)
    else:
        if not re.fullmatch(r'[0-9a-f]{64}', args.hash):
            raise ValueError('authorize needs --hash: the plan batch hash given in the runner prompt')
        result = authorize(root, args.target, args.hash)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, Conflict) as exc:
        print('jev-commission: %s' % exc, file=sys.stderr)
        sys.exit(2)
