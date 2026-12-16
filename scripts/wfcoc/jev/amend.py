"""Pre-spawn amendment of ONE commissioned task of a sprint controller (issue #1931, part A).

The owner/leader supplies a complete new task brief plus the identities it replaces. The controller stores the brief as
content-addressed immutable content, binds the new revision into the sprint manifest, and invalidates exactly the
affected planning proofs (the task's brainstorm, plan and independent plan check). Nothing is rewritten in place:
the previous brief, receipts and authorization are archived in the append-only `amendments` history, every attempt and
repair counter is kept, other tasks and the partial-commission hold are untouched, and execution stays unauthorized until
the leader authorizes the hash of the freshly checked plans.

This is not a state backdoor: there is no re-register, no counter reset and no way to touch a spawned/active task.
"""
import copy
import os
import time

from . import ledger
from .context import digest
from .jobs import _fsync_dir
from .manifest import HASH, validate
from .routing import policy_hash
from .state import Conflict

MAX_AMENDMENTS = 2        # per task: one amendment more than the legacy plan-repair budget never exists
MAX_BRIEF_BYTES = 128 * 1024
KEYS = {'schema_version', 'task', 'base_state_revision', 'base_manifest_hash', 'base_plan_revision',
        'base_brief_sha256', 'reason', 'owner_decision', 'brief', 'red_checkpoint'}
PLANNING = ('brainstorm', 'plan', 'plan_check')


def _text(request, key, limit=1000):
    value = request.get(key)
    if not isinstance(value, str) or not value.strip() or len(value) > limit or '\x00' in value:
        raise ValueError('amendment needs a non-empty %s (at most %d characters)' % (key, limit))
    return value.strip()


def _validate(request):
    if not isinstance(request, dict) or set(request) - KEYS or request.get('schema_version') != 1:
        raise ValueError('invalid amendment request')
    for key in ('task', 'base_manifest_hash', 'base_brief_sha256'):
        if not isinstance(request.get(key), str):
            raise ValueError('amendment needs ' + key)
    for key in ('base_manifest_hash', 'base_brief_sha256'):
        if not HASH.fullmatch(request[key]):
            raise ValueError('amendment %s must be a SHA-256' % key)
    for key in ('base_state_revision', 'base_plan_revision'):
        if type(request.get(key)) is not int or request[key] < 0:
            raise ValueError('amendment needs an integer ' + key)
    if 'red_checkpoint' in request and type(request['red_checkpoint']) is not bool:
        raise ValueError('red_checkpoint is a boolean')
    brief = request.get('brief')
    if not isinstance(brief, str) or not brief.strip() or len(brief.encode()) > MAX_BRIEF_BYTES or '\x00' in brief:
        raise ValueError('amendment needs the complete new brief (non-empty, at most %d bytes)' % MAX_BRIEF_BYTES)
    return _text(request, 'reason'), _text(request, 'owner_decision')


def _store(controller, task, body):
    """Immutable, content-addressed brief; an existing file must already hold exactly these bytes."""
    root = controller.root
    folder = controller.directory / 'amendments'
    for part in (folder, folder / task):
        if part.is_symlink():
            raise ValueError('refusing a symlink amendment directory')
    folder = folder / task
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = folder / (digest(body) + '.md')
    if target.is_symlink() or not target.resolve().is_relative_to(root):
        raise ValueError('unsafe amendment artifact path')
    try:
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        if target.read_bytes() != body:
            raise Conflict('immutable amendment content conflict')
    else:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(body)
            stream.flush()
            os.fsync(stream.fileno())
        _fsync_dir(folder)
    return {'path': str(target.resolve().relative_to(root)), 'sha256': digest(body)}


def amend_task(controller, request):
    reason, decision = _validate(request)
    body = request['brief'].encode()
    with controller.store._lock():
        state = controller.store._read()
        if 'manifest' not in state or state['manifest']['kind'] != 'sprint':
            raise Conflict('task amendment applies only to a registered sprint controller')
        old = state['manifest']
        task_id = request['task']
        task = next((t for t in old['tasks'] if t['id'] == task_id), None)
        if task is None:
            raise Conflict('task %s is not commissioned in this sprint' % task_id)
        if (state['revision'] != request['base_state_revision'] or state['manifest_hash'] != request['base_manifest_hash']
                or old['plan_revision'] != request['base_plan_revision']
                or task['brief']['sha256'] != request['base_brief_sha256']):
            raise Conflict('stale amendment: state revision, manifest hash, plan revision or brief changed')
        if state.get('status') == 'done':
            raise Conflict('cannot amend a completed workflow')
        if any(j['status'] in ('starting', 'running') for j in state['jobs'].values()):
            raise Conflict('cannot amend under an active job; stop or wait for it first')
        if any(state['jobs'][task_id + ':' + kind]['status'] != 'pending' for kind in ('spawn', 'task_done')):
            raise Conflict('task %s already has a spawn; amending an executing task needs its own contract' % task_id)
        history = state.setdefault('amendments', [])
        if sum(a['task'] == task_id for a in history) >= MAX_AMENDMENTS:
            raise Conflict('amendment budget exhausted for %s' % task_id)
        if digest(body) == task['brief']['sha256']:
            raise ValueError('the amended brief is identical to the commissioned one')
        brief = _store(controller, task_id, body)
        now = controller.clock()
        manifest = copy.deepcopy(old)
        revised = next(t for t in manifest['tasks'] if t['id'] == task_id)
        revised['brief'] = brief
        if 'red_checkpoint' in request:
            if request['red_checkpoint']:
                revised['red_checkpoint'] = True
            else:
                revised.pop('red_checkpoint', None)
        manifest['plan_revision'] = old['plan_revision'] + 1
        manifest['execution_authorized'] = False
        manifest['semantic_approval'] = old['semantic_approval'] + ' | amended %s r%d: %s' % (
            task_id, manifest['plan_revision'], reason[:120])
        manifest = validate(controller.root, manifest)
        affected = {task_id + ':' + kind for kind in PLANNING}
        invalidated = {name: copy.deepcopy(state['jobs'][name]) for name in sorted(affected)}
        fresh = {}
        for name in affected:
            before = state['jobs'][name]
            record = {'id': name, 'kind': before['kind'], 'depends': list(before['depends']), 'status': 'pending',
                      'task': task_id,
                      # Counters are lifetime facts and never reset; `attempt_base` only opens the one bounded window
                      # this revision needs (budget = attempts - attempt_base), and amendments are capped.
                      'attempt_base': before['attempts'], 'amendment': len(history) + 1}
            record.update({k: v for k, v in before.items() if k.endswith('attempts')})
            fresh[name] = record
        cases_before = {c['id'] for c in state.get('cases', []) if c['status'] in ledger.OPEN}
        state['jobs'].update(fresh)
        escalated = next((c for c in state.get('cases', []) if c['id'] == state.get('escalated')), None)
        if escalated and escalated.get('job_id') in affected:   # an escalation of another task keeps halting automation
            escalated.update(status='superseded', resolution={'directive': 'amend', 'at': now})
            cases_before.add(escalated['id'])
            state['escalated'] = None
        ledger.supersede(state, now, job_ids=affected)
        if state.get('status') == 'escalated' and not state.get('escalated'):
            state['status'] = 'running'
            ledger.sync(state)
        record = {'seq': len(history) + 1, 'task': task_id, 'at': now, 'reason': reason, 'owner_decision': decision,
                  'base_state_revision': state['revision'], 'base_manifest_hash': state['manifest_hash'],
                  'from_plan_revision': old['plan_revision'], 'to_plan_revision': manifest['plan_revision'],
                  'old_brief': copy.deepcopy(task['brief']), 'new_brief': brief,
                  'red_checkpoint': bool(revised.get('red_checkpoint')), 'invalidated': invalidated,
                  'superseded_cases': sorted(cases_before - {c['id'] for c in state.get('cases', [])
                                                              if c['status'] in ledger.OPEN}),
                  'previous_authorization': copy.deepcopy(state.get('authorization')),
                  'previous': history[-1]['id'] if history else None,
                  'to_manifest_hash': policy_hash(manifest)}
        record['id'] = policy_hash(record)
        history.append(record)
        state.update(manifest=manifest, manifest_hash=policy_hash(manifest), authorization=None)
        controller._view(state)   # validate the whole graph before the atomic pointer changes
        controller.store._write(state)
        return controller._view(state)
