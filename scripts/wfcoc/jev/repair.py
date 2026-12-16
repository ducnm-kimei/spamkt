"""Content-addressed task plan revisions with one atomic state/active-pointer commit."""
import copy
import json
import os
from pathlib import Path
import re
import subprocess

from . import ledger
from .context import digest, reference, MAX_BYTES
from .jobs import _fsync_dir
from .manifest import validate, jobs, in_scope, overlaps
from .routing import policy_hash
from .state import Conflict


def candidate_hash(candidate):
    return digest(json.dumps(candidate, sort_keys=True).encode())


def publish(controller, revision, candidate, approval):
    """Caller supplies an independently checked candidate, never executable instructions.

    Immutable content is fsynced before the sole active pointer (state.json) changes.
    Failed staging leaves unreachable content only. No existing prompt is overwritten.
    """
    keys = {'schema_version', 'target', 'base_plan_revision', 'base_head_sha', 'reason', 'manifest', 'contents'}
    if not isinstance(candidate, dict) or set(candidate) != keys or candidate['schema_version'] != 1:
        raise ValueError('invalid plan-content candidate')
    identity = candidate_hash(candidate)
    if len(json.dumps(candidate).encode()) > 65536:
        raise ValueError('plan repair packet exceeds 64 KiB; split the repair')
    if (approval.get('candidate_sha256') != identity or approval.get('reviewed_sha') != candidate['base_head_sha']
            or approval.get('verdict') != 'approve' or approval.get('findings') != []):
        raise ValueError('independent content check must approve exact candidate/head')
    contents = candidate['contents']
    if (not isinstance(contents, dict) or not contents.get('plan.md') or len(contents) > 16
            or any(not re.fullmatch(r'plan\.md|prompt-[A-Za-z0-9._-]+\.md', name)
                   or not isinstance(text, str) or not text.strip()
                   or len(text.encode()) > (MAX_BYTES-1024 if name != 'plan.md' else 65536)
                   for name, text in contents.items())):
        raise ValueError('candidate requires bounded full plan/prompt content')
    with controller.store._lock():
        state = controller.store._read()
        old = state['manifest']
        if (controller.directory/'jobs/draining').exists() or state['status'] == 'done':
            raise Conflict('cannot publish a plan revision into a stopped/completed runtime')
        head = subprocess.check_output(['git', '-C', str(controller.root), 'rev-parse', 'HEAD'], text=True).strip()
        if (state['revision'] != revision or candidate['base_head_sha'] != head
                or old['plan_revision'] != candidate['base_plan_revision']):
            raise Conflict('stale plan/head/content revision')
        if old['kind'] != 'task' or candidate['target'] != old['target']:
            raise Conflict('plan repair belongs to a different task')
        if any(j['status'] in ('starting', 'running') for j in state['jobs'].values()):
            raise Conflict('cannot repair content under an active job')
        if state.get('repair_count', 0) >= 2:
            raise Conflict('task plan repair budget exhausted; phase renaming cannot reset it')
        m = copy.deepcopy(candidate['manifest'])
        if (m.get('target') != old['target'] or m.get('kind') != 'task'
                or m.get('requirements_hash') != old['requirements_hash']
                or m.get('execution_authorized') != old['execution_authorized']
                or m.get('plan_revision') != old['plan_revision']+1):
            raise Conflict('repair changed task/requirements/authorization/revision')
        allowed = [p for phase in old['phases'] for p in phase['allowed_paths']]
        if any(not in_scope(p, allowed) for phase in m['phases'] for p in phase['allowed_paths']):
            raise Conflict('scope expansion requires the leader')
        if not {a for p in old['phases'] for a in p['acceptance']} <= {a for p in m['phases'] for a in p['acceptance']}:
            raise Conflict('repair removed acceptance requirements')
        previous = {p['id']: p for p in old['phases']}
        changed_ids = {p['id'] for p in old['phases'] if p not in m['phases']}
        active_case = ledger.active(state)
        if active_case and active_case.get('job_id'):
            affected = state['jobs'][active_case['job_id']].get('phase')
            if affected not in changed_ids:
                raise Conflict('candidate does not repair the active case contract')
        lineage = {}
        for phase in m['phases']:
            ancestors = [p for p in old['phases'] if any(overlaps(a, b)
                         for a in p['allowed_paths'] for b in phase['allowed_paths'])]
            lineage[phase['id']] = ancestors
            if ancestors and phase['risk'] < max(p['risk'] for p in ancestors):
                raise Conflict('repair lowered an overlapping phase risk floor')
        for phase in old['phases']:
            replacement = next((p for p in m['phases'] if p['id'] == phase['id']), None)
            finished = state['jobs'][phase['id']+':finish']['status'] == 'done'
            if finished and replacement != phase:
                raise Conflict('completed phase history is immutable')
        dest = controller.directory/'revisions'/('r%d-%s' % (m['plan_revision'], identity))
        if dest.is_symlink() or not dest.resolve().is_relative_to(controller.root):
            raise ValueError('unsafe revision directory')
        dest.mkdir(parents=True, exist_ok=True, mode=0o700)
        refs = {}
        for name, text in contents.items():
            file = dest/name
            if file.is_symlink():
                raise ValueError('symlink revision artifact')
            try:
                with file.open('x') as stream:
                    stream.write(text)
                    stream.flush()
                    os.fsync(stream.fileno())
            except FileExistsError:
                if file.read_text() != text:
                    raise Conflict('immutable revision content conflict')
            refs[name] = {'path': str(file.relative_to(controller.root)), 'sha256': digest(text.encode())}
        _fsync_dir(dest)
        _fsync_dir(dest.parent)
        used = {'plan.md'}
        for phase in m['phases']:
            if phase != previous.get(phase['id']):
                name = phase['prompt']['path']
                if name not in refs or phase['prompt']['sha256'] != refs[name]['sha256']:
                    raise ValueError('changed phase requires its exact complete replacement prompt')
                phase['prompt'] = refs[name]
                used.add(name)
        if used != set(contents):
            raise ValueError('unreferenced candidate content')
        m = validate(controller.root, m)
        revised = jobs(m)
        for phase in m['phases']:
            unchanged = phase == previous.get(phase['id'])
            for name, record in revised.items():
                if record.get('phase') == phase['id']:
                    prior = state['jobs'].get(name, {})
                    if unchanged:
                        if prior.get('status') in ('done', 'skipped') and prior['depends'] != record['depends']:
                            raise Conflict('repair reordered executed dependencies')
                        revised[name] = {**prior, 'depends': record['depends']}
                    else:
                        record['attempts'] = max([prior.get('attempts', 0)]+[
                            state['jobs'].get(p['id']+':'+record['kind'], {}).get('attempts', 0) for p in lineage[phase['id']]])
        state_before_jobs = state['jobs']
        state.update(manifest=m, manifest_hash=policy_hash(m), jobs=revised, status='running',
                     repair_count=state.get('repair_count', 0)+1,
                     active_plan={'revision': m['plan_revision'], 'candidate_sha256': identity,
                                  'plan': refs['plan.md'], 'artifacts': refs, 'approval': approval})
        state.setdefault('phase_history', []).extend(
            {'plan_revision': old['plan_revision'], 'phase': p,
             'jobs': {name: job for name, job in state_before_jobs.items() if job.get('phase') == p['id']}}
            for p in old['phases'] if p['id'] in changed_ids)
        ledger.supersede(state, controller.clock(), job_ids={name for name, job in state_before_jobs.items()
                         if job.get('phase') in changed_ids},
                         case_ids={active_case['id']} if active_case and not active_case.get('job_id') else set())
        controller._view(state)  # validate the whole dependency graph before the atomic pointer changes
        controller.store._write(state)
        controller._park_resolved(state)
        view = controller._view(state)
    if view['manifest'].get('execution_authorized'):
        from .production import record_approved
        record_approved(controller.root, view['manifest']['target'], view['manifest_hash'])  # independently checked, scope-bounded repair
    return view
