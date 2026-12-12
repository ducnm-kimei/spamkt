"""Leader-commissioned planning jobs and explicit lane-plan inheritance."""
import copy
import json
from pathlib import Path

from .artifacts import read_json, write_json
from .context import reference, digest, MAX_BYTES
from .manifest import validate, in_scope
from .routing import policy_hash
from .semantic import model


def prepare(root, directory, task, bundle):
    if set(bundle) != {'manifest', 'contents'} or not isinstance(bundle['contents'], dict):
        raise ValueError('planner must supply a manifest and complete plan/prompt contents')
    m = copy.deepcopy(bundle['manifest'])
    if (m.get('target') != task['id'] or m.get('kind') != 'task' or m.get('plan_revision') != 1
            or m.get('requirements_hash') != task['brief']['sha256'] or m.get('execution_authorized') is not False):
        raise ValueError('commissioned plan identity/requirements mismatch')
    dest = directory/'plans'/task['id']/policy_hash(bundle)
    dest.mkdir(parents=True, exist_ok=True, mode=0o700)
    refs = {}
    from .manifest import relative
    for name, text in bundle['contents'].items():
        relative(name)
        if (name != 'plan.md' and not (name.startswith('prompt-'+task['id']) and name.endswith('.md'))
                or '/' in name or not isinstance(text, str) or not text.strip()
                or len(text.encode()) > (65536 if name == 'plan.md' else MAX_BYTES-1024)):
            raise ValueError('invalid/big planner artifact')
        path = dest/name
        if path.is_symlink():
            raise ValueError('symlink planning artifact')
        try:
            with path.open('x') as stream:
                stream.write(text)
        except FileExistsError:
            if path.read_text() != text:
                raise ValueError('immutable planning content conflict')
        refs[name] = {'path': str(path.relative_to(root)), 'sha256': digest(text.encode())}
    if 'plan.md' not in refs:
        raise ValueError('missing human-readable task plan')
    used = {'plan.md'}
    for phase in m.get('phases', []):
        name = phase['prompt']['path']
        if name not in refs or phase['prompt']['sha256'] != refs[name]['sha256']:
            raise ValueError('planner prompt hash does not match content')
        if any(not in_scope(p, task.get('footprint', [])) for p in phase['allowed_paths']):
            raise ValueError('task plan exceeds commissioned footprint')
        if phase['risk'] < task['risk']:
            raise ValueError('task plan lowered the commissioned risk floor')
        phase['prompt'] = refs[name]
        used.add(name)
    if used != set(refs):
        raise ValueError('unreferenced planning content')
    m = validate(root, m)
    prepared = {'manifest': m, 'artifacts': refs}
    file = dest/'prepared.json'
    write_json(file, prepared)
    return {'plan_sha256': policy_hash(prepared),
            'plan_ref': {'path': str(file.relative_to(root)), 'sha256': digest(file.read_bytes())}}


def execute(executor, state, job, run, env):
    task = next(t for t in state['manifest']['tasks'] if t['id'] == job['task'])
    brief = reference(executor.root, task['brief']).read_text()
    kind = job['kind']
    task_state = executor.directory/'task-assessments'/task['id']
    task_state.mkdir(parents=True, exist_ok=True)
    write_json(task_state/'config.json', read_json(executor.directory/'config.json'))
    task_brief = {'task_id': task['id'], 'goal': brief, 'allowed_paths': task['footprint']}
    write_json(task_state/'task-brief.json', task_brief)
    assessment = None
    if kind in ('brainstorm', 'plan'):
        result, area = executor.assess(kind, task['id'], task['complexity'], task['risk'], task['footprint'], task_state)
        assessment = (result, area, task['id'], task_state)
    if kind == 'brainstorm':
        result = model(executor, 'brainstorm', 'Analyze this leader-commissioned task. Return '
                       '{"analysis":"...","unresolved_questions":[]}; preserve open questions.\n'+brief,
                       run, env, task['complexity'], task['risk'], assessment)
        if not result.get('analysis') or result.get('unresolved_questions') != []:
            raise ValueError('brainstorm has unresolved semantic questions')
        write_json(run/'brainstorm.json', result)
        return {'outcome': 'success', 'analysis_ref': {'path': str((run/'brainstorm.json').relative_to(executor.root)),
                                                     'sha256': digest((run/'brainstorm.json').read_bytes())}}
    if kind == 'plan':
        analysis = state['jobs'][task['id']+':brainstorm']['receipt']['analysis_ref']
        result = model(executor, 'plan',
            'Produce a complete executable task plan under the existing workflow contract. '
            'Read scripts/wfcoc/jev/manifest.py. Return {"manifest":{...},"contents":{"plan.md":"full plan",'
            '"prompt-'+task['id']+'a.md":"full operative instructions"}}. Phase prompt paths name those '
            'content keys, sha256 is SHA-256 of exact UTF-8 text. No code edits. Requirements hash must be '
            +task['brief']['sha256']+'. execution_authorized=false; plan_revision=1; kind=task; target='+task['id']
            +'. Include tests, source anchors, required skills, acceptance, dependencies, risk floors.\n'
            +json.dumps({'commission': task, 'brief': brief, 'brainstorm': read_json(reference(executor.root, analysis))}),
            run, env, task['complexity'], task['risk'], assessment)
        return {'outcome': 'success', **prepare(executor.root, executor.directory, task, result)}
    planned = state['jobs'][task['id']+':plan']['receipt']
    prepared = read_json(reference(executor.root, planned['plan_ref']))
    if policy_hash(prepared) != planned['plan_sha256']:
        raise ValueError('prepared plan content hash mismatch')
    if kind == 'plan_check':
        result = model(executor, 'review', 'Independently check this task plan and all referenced prompts '
            'against the commissioned brief/current source, CLAUDE.md and required tests/review/gates. '
            'Return {"verdict":"approve|reject","findings":[],"plan_sha256":"'+planned['plan_sha256']+'"}.\n'
            +json.dumps({'brief': brief, 'plan': prepared}), run, env, task['complexity'], task['risk'])
        if result.get('verdict') != 'approve' or result.get('findings') != [] or result.get('plan_sha256') != planned['plan_sha256']:
            raise ValueError('independent plan content check rejected candidate')
        return {'outcome': 'success', **result}
    if kind == 'spawn':
        task_brief['acceptance'] = [a for p in prepared['manifest']['phases'] for a in p['acceptance']]
        write_json(task_state/'task-brief.json', task_brief)
        executor.assess('code', task['id'], task['complexity'], task['risk'], task['footprint'], task_state)
        # cook2-lanes keeps the real claim/slot/PREP/worktree/runner checks.
        executor.call(['bash', 'scripts/cook2-lanes.sh', 'spawn', task['id'], state['manifest']['target'],
                       state['manifest'].get('merge_mode', 'auto')], env, run/'spawn.log')
        return {'outcome': 'success', 'task': task['id'], 'spawn_run_id': job['run_id']}
    raise ValueError('unsupported commissioned planning job')
