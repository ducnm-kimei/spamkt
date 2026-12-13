"""Candidate-branch trial of S11-01 then S11-02 (serial, task-only): everything that is not publication itself.

A trial runs the ordinary production path (ship, independent R3 review, finish.sh, a task gate) against ONE feature
integration branch instead of `dev`. Its authority is the existing owner-private trial grant (schema 2 plus the pinned
tooling commit); the plan approval grants nothing. Two commits matter:

  tooling_sha  C   the candidate commit whose gate/helper/policy/classifier code is trusted. Every gate script, the
                   classifier, the dispatch policy and the reviewer definitions are read from C, never from a task PR.
  base_branch  B   the feature branch that phase PRs squash into. Its tip moves ONLY through merges that this module
                   recorded after the independent merge confirmation: `accepted_tip` walks the ledger from the grant's
                   base_sha and refuses any tip it cannot reach that way (an arbitrary descendant is not accepted).

Metadata lives in the target's own `.cook2/<target>/trial/` namespace: config.json (sticky marker), merges.jsonl (the
authorized-merge ledger), task-gate.json (trial gate summary) and complete.json (trial completion). Nothing here writes
`.cook2/done`, a claim, a docs row, a red mark or the production CI cache.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from .artifacts import write_json
from .manifest import in_scope

TARGETS = ('S11-01', 'S11-02')  # the only tasks a trial may run; extend deliberately, never by environment
NAMESPACE = 'trial'
CONFIG, MERGES, COMPLETE, GATE = 'config.json', 'merges.jsonl', 'complete.json', 'task-gate.json'
SHA = re.compile(r'[0-9a-f]{40}')
BRANCH = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/-]*')
ROW_KEYS = {'pr', 'phase', 'head', 'parent', 'merge_commit', 'files', 'mode'}


def directory(root, target):
    return Path(root) / '.cook2' / target / NAMESPACE


def check_target(target):
    if target not in TARGETS:
        raise ValueError('a trial runs only %s; %r is not one of them' % (', '.join(TARGETS), target))


def valid_branch(value):
    return (isinstance(value, str) and bool(BRANCH.fullmatch(value)) and '..' not in value and not value.endswith(('/', '.lock'))
            and value not in ('dev', 'main') and not value.startswith('cook2/'))


def rows(root, target):
    file = directory(root, target) / MERGES
    if file.is_symlink():
        raise ValueError('trial merge ledger must not be a symlink')
    if not file.exists():
        return []
    out = []
    for number, line in enumerate(file.read_text().splitlines(), 1):
        try:
            row = json.loads(line)
        except ValueError:
            row = None
        if not isinstance(row, dict) or not ROW_KEYS <= set(row):  # fail closed: a damaged ledger accepts no movement
            raise ValueError('trial merge ledger line %d is not a recorded merge' % number)
        out.append(row)
    return out


def accepted_tip(tools, grant, ledger_root=None):
    """The registered base, advanced only by recorded merges that are plain squash children inside the approved scope."""
    from . import production
    current = grant['base_sha']
    for row in rows(ledger_root or tools.root, grant['target']):
        entry = grant['phases'].get(row['phase'])
        merge = row['merge_commit']
        if (entry is None or row['mode'] != 'trial' or row['parent'] != current or not isinstance(merge, str)
                or not SHA.fullmatch(merge) or not isinstance(row['files'], list)):
            raise ValueError('trial merge ledger is not an authorized chain from the registered base')
        _check_link(tools, entry, current, merge, row['files'])
        current = merge
    return current


def _check_link(tools, entry, parent, merge, recorded_files):
    """One link of the accepted chain: a plain squash child of `parent` changing exactly the recorded in-scope files."""
    from . import production
    if tools.git('rev-list', '--parents', '-n', '1', merge).split() != [merge, parent]:
        raise ValueError('recorded trial merge %s is not a plain child of the previous accepted tip' % merge[:7])
    files = sorted(x for x in tools.git('diff', '--name-only', '--no-renames', parent, merge).splitlines() if x)
    if files != sorted(recorded_files):
        raise ValueError('recorded trial merge %s changed other files than the ones recorded' % merge[:7])
    for path in files:
        if production.protected(path) or not in_scope(path, entry['allowed_paths']):
            raise ValueError('recorded trial merge %s touches %s outside the approved footprint' % (merge[:7], path))


def check_tooling(tools, grant, tip):
    """C exists, is part of the registered base and nothing protected changed between C and the accepted tip."""
    from . import production
    c = grant['tooling_sha']
    tools.git('cat-file', '-e', c + '^{commit}')
    if not tools.is_ancestor(c, grant['base_sha']):
        raise ValueError('the pinned tooling commit is not contained in the registered trial base')
    for path in tools.git('diff', '--name-only', '--no-renames', c, tip).splitlines():
        if production.protected(path):
            raise ValueError('protected workflow/gate code %s differs from the pinned tooling commit' % path)


def record_merge(root, grant, phase_id, pr, head, parent, merge_commit, files):
    """Append the authorized merge once (idempotent by merge commit); the only way the accepted tip ever moves."""
    for row in rows(root, grant['target']):
        if row['merge_commit'] == merge_commit:
            return row
    row = {'ts': time.time(), 'pr': pr, 'phase': phase_id, 'head': head, 'parent': parent, 'merge_commit': merge_commit,
           'files': sorted(files), 'mode': 'trial', 'grant_sha256': grant['grant_sha256'], 'tooling_sha': grant['tooling_sha']}
    path = directory(root, grant['target'])
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (path / MERGES).open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(row, sort_keys=True) + '\n')
        stream.flush()
        os.fsync(stream.fileno())
    return row


def context(root, target, grant_file, base=None, tooling=None):
    """Everything a helper must know, validated against the owner-private grant and live git. Raises ValueError."""
    from . import production
    from .controller import Controller
    check_target(target)
    root = Path(root).resolve()
    state = Controller(root, root / '.cook2' / target / 'jev').read()
    if state.get('manifest', {}).get('target') != target:
        raise ValueError('no registered workflow for %s in this worktree' % target)
    grant = production.load_grant(root, grant_file, state)
    if grant['mode'] != production.TRIAL or grant['target'] != target:
        raise ValueError('the grant is not a trial grant for %s' % target)
    if (base is not None and base != grant['base_branch']) or (tooling is not None and tooling != grant['tooling_sha']):
        raise ValueError('trial base/tooling differ from the registered grant')
    tools = production.Tools(root, production.helper_env(target, root))
    tip = production._base_sha(tools, grant)
    files = sorted({f for row in rows(root, target) for f in row['files']})
    return {'target': target, 'repository': grant['repository'], 'base_branch': grant['base_branch'],
            'tooling_sha': grant['tooling_sha'], 'tip': tip, 'files': files}


# --- runner bootstrap (before and after the control worktree exists) -----------------------------------------

def base_tip(main, target, grant_file, worktree=None):
    """Validate the grant's shape, fetch the feature base and return its accepted tip (the checkout commit)."""
    from . import production
    check_target(target)
    grant = production.grant_shape(main, grant_file)
    if grant['mode'] != production.TRIAL or grant['target'] != target:
        raise ValueError('the grant is not a trial grant for %s' % target)
    tools = production.Tools(main, production.helper_env(target, main))
    ledger_root = worktree if worktree and Path(worktree).is_dir() else None
    tools.git('fetch', '-q', 'origin', grant['base_branch'])
    tip, expected = tools.git('rev-parse', grant['base_ref']), accepted_tip(tools, grant, ledger_root)
    if tip != expected and ledger_root:
        reconcile_finish(tools, grant, Path(ledger_root).resolve(), tip, expected)
    return production._base_sha(tools, grant, ledger_root=ledger_root)  # strict re-validation of the whole chain


def _intents(file):
    """Recorded finish intents of one phase ledger, minus those already settled as merged. Read only (no mkdir)."""
    if not file.is_file() or file.is_symlink():
        return []
    rows = []
    for line in file.read_text().splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and row.get('effect') == 'finish':
            rows.append(row)
    merged = {r.get('id') for r in rows if r.get('stage') == 'outcome' and r.get('settled') is True}
    return [r for r in rows if r.get('stage') == 'intent' and r.get('id') not in merged]


def reconcile_finish(tools, grant_shape, worktree, tip, expected):
    """Cold-restart recovery of the crash window "GitHub merged, ledger row not yet appended" (production.finish died
    between the merge request and `_record_trial_merge`). Only a durable finish intent that this exact authorization
    recorded BEFORE its merge request may explain the unrecorded tip: same grant digest, manifest hash, repository,
    feature base, phase branch, PR, reviewed head, files and parent (= the current accepted tip), and the very PR the
    phase's trial ship receipt names. GitHub is re-read independently (read only) and the squash commit must be the
    remote tip itself, a plain child of the accepted tip changing exactly the intent's in-scope files. Then the row is
    appended once (record_merge is idempotent by merge commit); the runtime's existing finish adoption later settles
    the intent and produces the receipt. Nothing is merged, commented, pushed or settled here; anything else raises.
    """
    from . import production
    from .controller import Controller
    jev = worktree / '.cook2' / grant_shape['target'] / 'jev'
    state = Controller(worktree, jev).read() if (jev / 'state.json').is_file() else {}
    if state.get('manifest', {}).get('target') != grant_shape['target']:
        raise ValueError('trial base moved and no registered workflow can explain it; reconcile manually')
    grant = production.load_grant(worktree, grant_shape['grant_file'], state)
    found = {}
    for phase in state['manifest'].get('phases', []):
        entry = grant['phases'].get(phase['id'])
        shipped = (state.get('jobs', {}).get(phase['id'] + ':ship') or {}).get('receipt') or {}
        if entry is None or 'finish' not in entry['effects'] or shipped.get('publication_mode') != production.TRIAL:
            continue
        mine = {**production.binding(grant, state, phase), 'pr': shipped.get('pr'), 'head': shipped.get('head_sha'),
                'paths': sorted(shipped.get('changed_files') or []), 'from_tip': expected}
        for row in _intents(jev / 'publication' / (phase['id'] + '.jsonl')):
            if all(row.get(k) == v for k, v in mine.items()):
                found[(phase['id'], mine['pr'], mine['head'])] = (phase, entry, mine)
    if len(found) != 1:
        raise ValueError('trial base %s moved to %s and %s recorded finish intent of this authorization explains it; '
                         'not adopted (reconcile manually)' % (grant['base_branch'], tip[:7], 'no' if not found else 'more than one'))
    phase, entry, mine = next(iter(found.values()))
    facts = production.verify_pr(tools, grant, phase['branch'], mine['pr'], mine['head'], mine['paths'], merged=True)
    commit = (facts.get('mergeCommit') or {}).get('oid', '')
    if commit != tip:
        raise ValueError('the merge commit GitHub reports for PR #%s is not the feature base tip %s; not adopted'
                         % (mine['pr'], tip[:7]))
    _check_link(tools, entry, expected, commit, mine['paths'])
    record_merge(worktree, grant, phase['id'], mine['pr'], mine['head'], expected, commit, mine['paths'])


def live_pids(target_dir):
    """Pids recorded at every marker a runner/helper really writes: runner/lock/pid, runner/hold, running/<pid> (cook2_mark_running),
    lock-* (cook_lock: a symlink to the pid, or an old directory with a pid file) and unfinished Jev worker registrations."""
    out = []
    one = lambda file: out.append(file.read_text().strip()) if file.is_file() else None
    one(target_dir / 'runner' / 'lock' / 'pid')
    one(target_dir / 'runner' / 'hold')
    if (target_dir / 'running').is_dir():
        out += [x.name for x in (target_dir / 'running').iterdir()]
    for lock in target_dir.glob('lock-*'):
        if lock.suffix == '.what':
            continue
        if lock.is_symlink():
            out.append(os.readlink(lock))
        elif lock.is_dir():
            one(lock / 'pid')
    for reg in (target_dir / 'jev').glob('**/worker.json') if (target_dir / 'jev').is_dir() else []:
        if not (reg.parent / 'receipt.json').exists():
            try:
                out.append(str(json.loads(reg.read_text()).get('pid', '')))
            except ValueError:
                out.append('')
    return [int(x) for x in out if x.isdigit()]


def _resumable_phase(tools, worktree, target, branch, ref):
    """The exact registered phase branch, still at the head its review/ship receipts bound, may resume where it stands."""
    from .controller import Controller
    state = Controller(worktree, worktree / '.cook2' / target / 'jev').read()
    if state.get('manifest', {}).get('target') != target:
        raise ValueError('the control worktree has a branch checked out and no registered workflow for %s' % target)
    head = tools.git('rev-parse', 'HEAD')
    for phase in state['manifest'].get('phases', []):
        receipt = (state.get('jobs', {}).get(phase['id'] + ':ship') or {}).get('receipt') or {}
        if (phase['branch'] == branch and receipt.get('publication_mode') == 'trial' and receipt.get('head_sha') == head
                and SHA.fullmatch(str(receipt.get('trial_base_sha', ''))) and tools.is_ancestor(receipt['trial_base_sha'], ref)):
            return phase['id']
    raise ValueError('the checked out branch %s is not a registered trial phase at its shipped head; refusing to reuse' % branch)


def reuse(main, worktree, target, ref, grant_file=None):
    """An existing control worktree is reused when clean, idle and matching: either detached strictly behind the candidate base, or
    on its exact registered phase branch at the shipped head (a restart after ship/review, finish pending). Never reset or detached."""
    from . import production
    check_target(target)
    worktree, main = Path(worktree).resolve(), Path(main).resolve()
    if not (worktree.name.endswith('-cook2-' + target.lower())
            or worktree == main.with_name(main.name + '-wfcoc-jev-' + target.lower())):
        raise ValueError('%s is not the control worktree of %s' % (worktree, target))
    tools = production.Tools(worktree, production.helper_env(target, worktree))
    common = lambda path: Path(subprocess.run(['git', '-C', str(path), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                                              capture_output=True, text=True, env=production.scrubbed_env()).stdout.strip()).resolve()
    if common(worktree) != common(main):
        raise ValueError('%s belongs to another repository' % worktree)
    branch = tools.git('branch', '--show-current')
    if tools.run(['git', 'status', '--porcelain=v1', '--untracked-files=all'], raw=True)[1].strip():
        raise ValueError('the control worktree is dirty')
    for pid in live_pids(worktree / '.cook2' / target):
        if _alive(pid):
            raise ValueError('a live process (%d) still works in this target; stop it first' % pid)
    config = directory(worktree, target) / CONFIG
    if grant_file and config.exists():
        _same_trial(json.loads(config.read_text()), production.grant_shape(main, grant_file))
    if branch:
        _resumable_phase(tools, worktree, target, branch, ref)
        return tools.git('rev-parse', 'HEAD')
    if not tools.is_ancestor('HEAD', ref):
        raise ValueError('the control worktree HEAD is not an ancestor of the candidate base; refusing to move it')
    tools.git('switch', '-q', '--detach', ref)
    return tools.git('rev-parse', 'HEAD')


def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _same_trial(config, grant):
    if (config.get('target') != grant['target'] or config.get('base_branch') != grant['base_branch']
            or config.get('tooling_sha') != grant['tooling_sha']):
        raise ValueError('this target already runs another trial (base/tooling differ); stop and clean it first')


def register(root, target, grant_file):
    from . import production
    from .controller import Controller
    from .engine import settings
    check_target(target)
    root = Path(root).resolve()
    jev = root / '.cook2' / target / 'jev'
    if not (jev / 'state.json').exists():
        raise ValueError('no registered plan for %s: plan and authorize the task first (existing plans are reused)' % target)
    cfg = settings(jev)
    if cfg.get('mode') != 'active' or 'phase' not in cfg.get('scopes', []):
        raise ValueError('Jev must be active with the phase scope for a trial (make wfcoc-jev-config)')
    state = Controller(root, jev).read()
    grant = production.load_grant(root, grant_file, state)
    if grant['mode'] != production.TRIAL or grant['target'] != target:
        raise ValueError('the grant is not a trial grant for %s' % target)
    existing = production.registered(jev)
    if existing is not None and production.action_of(existing) != production.TRIAL:
        raise ValueError('this target is registered for production publication; refusing to mix modes')
    config = directory(root, target) / CONFIG
    if config.exists():
        _same_trial(json.loads(config.read_text()), grant)
    tools = production.Tools(root, production.helper_env(target, root))
    tip = production._base_sha(tools, grant)  # the feature base must still be the accepted tip
    registered = production.register(root, jev, grant_file, state)
    directory(root, target).mkdir(parents=True, exist_ok=True, mode=0o700)
    write_json(config, {'schema_version': 1, 'target': target, 'grant_file': str(Path(grant_file).absolute()),
                        'base_branch': grant['base_branch'], 'tooling_sha': grant['tooling_sha'],
                        'repository': grant['repository']})
    return {**registered, 'tip': tip, 'tooling_sha': grant['tooling_sha']}


def config_grant(root, target):
    file = directory(root, target) / CONFIG
    if file.is_symlink() or not file.is_file():
        raise ValueError('no trial config')
    value = json.loads(file.read_text())
    if not isinstance(value, dict) or not isinstance(value.get('grant_file'), str):
        raise ValueError('damaged trial config')
    return value['grant_file']


def mark_complete(root, target, head_sha):
    """The ONLY completion record of a trial: never `.cook2/done`, a claim or a docs row."""
    directory(root, target).mkdir(parents=True, exist_ok=True, mode=0o700)
    write_json(directory(root, target) / COMPLETE, {'schema_version': 1, 'target': target, 'mode': 'trial',
                                                    'head_sha': head_sha, 'at': time.time()})


def main(argv=None):
    import argparse
    parser = argparse.ArgumentParser(description='Candidate-branch trial support (see jev/trial.py).')
    commands = parser.add_subparsers(dest='command', required=True)
    for name in ('context', 'base', 'reuse', 'register', 'config'):
        cmd = commands.add_parser(name)
        cmd.add_argument('--target', required=True)
        if name in ('context', 'register', 'config'):
            cmd.add_argument('--root', required=True)
        if name in ('base', 'reuse'):
            cmd.add_argument('--main', required=True)
        if name == 'base':
            cmd.add_argument('--wt')
        if name == 'reuse':
            cmd.add_argument('--wt', required=True)
            cmd.add_argument('--ref', required=True)
        if name in ('context', 'register', 'base'):
            cmd.add_argument('--grant', required=True)
        if name == 'reuse':
            cmd.add_argument('--grant')
        if name == 'context':
            cmd.add_argument('--base')
            cmd.add_argument('--tooling')
    args = parser.parse_args(argv)
    try:
        if args.command == 'context':
            print(json.dumps(context(args.root, args.target, args.grant, args.base, args.tooling), sort_keys=True))
        elif args.command == 'base':
            print(base_tip(args.main, args.target, args.grant, args.wt))
        elif args.command == 'reuse':
            print(reuse(args.main, args.wt, args.target, args.ref, args.grant))
        elif args.command == 'register':
            print(json.dumps(register(args.root, args.target, args.grant), sort_keys=True))
        else:
            print(config_grant(args.root, args.target))
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        print('jev-trial: ' + str(exc), file=sys.stderr)
        return 2
    return 0
