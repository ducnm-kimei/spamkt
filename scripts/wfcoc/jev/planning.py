"""Leader-commissioned planning jobs and explicit lane-plan inheritance."""
import copy
import json
from pathlib import Path

from .artifacts import read_json, write_json
from .context import reference, digest, MAX_BYTES
from .manifest import validate, in_scope
from .routing import policy_hash
from .semantic import model
from .quota import QuotaExhausted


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
    if task.get('red_checkpoint') and not any('red' in p for p in m['phases']):
        raise ValueError('this task opted in to the red checkpoint: a phase must declare "red" tests')
    prepared = {'manifest': m, 'artifacts': refs}
    file = dest/'prepared.json'
    write_json(file, prepared)
    return {'plan_sha256': policy_hash(prepared),
            'plan_ref': {'path': str(file.relative_to(root)), 'sha256': digest(file.read_bytes())}}


PLAN_REPAIRS = 2      # draft check -> revise rounds inside the plan job before the independent plan_check


def check_request(root, brief, prepared, plan_sha256, red=False):
    # The reviewer runs in a throwaway worktree at HEAD, where .cook2 does not exist: send the hash-checked text itself.
    contents = {name: reference(root, ref).read_text() for name, ref in prepared.get('artifacts', {}).items()}
    if red:
        jobs = ('Reject any plan that assumes a controller job/step the current workflow does not provide (the RED '
                'checkpoint IS provided for this task: a phase "red" runs the red_write test-only stage, then the '
                'controller-run red_check, then the implementation) or an input the commission does not supply and the '
                'planner does not request as a blocking input. Reject a plan in which a phase that adds or changes behavior '
                'lacks "red", whose red tests are not declared test files inside the phase scope, whose "expect" does not '
                'name the behavior that must fail, or whose prompt tells the writer to run Docker/make or to edit the red '
                'tests during implementation. ')
    else:
        jobs = ('Reject any plan that assumes a controller job/step the current workflow does not provide (for example a '
                'task-scoped test-red checkpoint job) or an input the commission does not supply and the planner does not '
                'request as a blocking input. ')
    return ('Independently check this task plan and all referenced prompts against the commissioned brief/current '
            'source, CLAUDE.md and required tests/review/gates. ' + jobs +
            'Return {"verdict":"approve|reject","findings":[],'
            '"plan_sha256":"' + plan_sha256 + '"}; findings lists only problems that must change (no nits).\n'
            + json.dumps({'brief': brief, 'plan': prepared, 'contents': contents}, ensure_ascii=False))


NO_RED_GUIDANCE = ('There is no task-scoped test-red checkpoint job; test-first '
                   'RED evidence is a task-gate/manual obligation (or a leader-run scratch worktree), never something a '
                   'controller step will produce before a phase. ')
RED_GUIDANCE = ('This task opted in to the controller RED checkpoint (the only extra jobs): a phase that carries '
                '"red":{"tests":["apps/x/test/a.test.ts"],"expect":["name of a behavior that must fail"]} first runs the '
                'test-only stage red_write (the writer writes only those test files, no Docker, no make, then stops), then '
                'the controller itself runs exactly those files in Docker with a fixed command (red_check) and accepts only '
                'a failing assertion of the expected behavior (a missing import, syntax error, timeout, skipped or green '
                'test is refused), and only then runs the implementation (write), which must not change those tests. Declare '
                '"red" on every phase that adds or changes behavior; tests must be *.test.*/*.spec.* files inside the phase '
                'allowed_paths that compile against the EXISTING source, so the failure is an assertion, and "expect" lists '
                'substrings of the test names that must fail. The task gate still runs those tests green afterwards. ')


def plan_request(task, brief, brainstorm):
    """The guidance the planner model receives. Keep it to jobs the controller actually runs: naming a job that
    does not exist (a test-red checkpoint) or an automatic evidence-collection step once made S11-01's plan_check
    reject an otherwise sound plan (owner decision 14/12/2026, A-ii)."""
    return ('Produce a complete executable task plan under the existing workflow contract. '
            'Read scripts/wfcoc/jev/manifest.py. Return {"manifest":{...},"contents":{"plan.md":"full plan",'
            '"prompt-'+task['id']+'a.md":"full operative instructions"}}. Phase prompt paths name those '
            'content keys, sha256 is SHA-256 of exact UTF-8 text. No code edits. Requirements hash must be '
            +task['brief']['sha256']+'. execution_authorized=false; plan_revision=1; kind=task; target='+task['id']
            +'. Include tests, source anchors, required skills, acceptance, dependencies, risk floors. The brainstorm '
            'decided_questions are settled decisions: follow the chosen answers and record owner follow-ups in plan.md. '
            'Per-PR verification is the light verify.sh only (gen, fmt, lint, plus migrate on schema changes); heavy '
            'tests, make up, smoke and E2E belong to the task/sprint gates, never to a phase acceptance. '
            'The controller runs only its existing jobs (brainstorm, plan, plan_check, spawn, phase, ship, finish): '
            'never invent a new controller job or step. ' + (RED_GUIDANCE if task.get('red_checkpoint') else NO_RED_GUIDANCE) +
            'Any external evidence a phase needs (for example offline '
            'inspection of an installed dependency) must already be supplied through the commission/brief as a '
            'referenced input with path and sha256; if it is missing, list it in plan.md as a blocking input request '
            'instead of assuming an automatic collection step. '
            'Follow docs/plan/workflow/planner-digest.md for lean context and output budgets: do not read long docs '
            'already summarized there, verify only facts not already grounded in the brief with targeted grep/sed '
            'reads, keep plan.md under 12 KB and every phase prompt at most 9 KB.\n'
            +json.dumps({'commission': task, 'brief': brief, 'brainstorm': brainstorm}))


DECISION_FLOOR = 50   # below this confidence (or with no invariant-safe option) a question still escalates


def decide(executor, task, brief, brainstorm, run, env, assessment):
    """Owner decision 14/12/2026: Jev answers brainstorm questions itself and keeps going. A separate model turn weighs
    the options of every question with a confidence (0-100); the model's pick must keep every CLAUDE.md invariant and be
    within 10 points of the best safe option (room for the safer of two near-equal options). An open item of
    docs/plan/open-questions.md is never answered here (CLAUDE.md): it escalates unless the task can proceed with the
    item explicitly kept out of scope (blocks_task false), which is recorded for the owner. The questions, options and
    choices are written to decisions.md and the sprint OWNER-REPORT.md (owner-spot-check) and become plan input; the
    leader is told at its next wake. Escalates only when a question has no invariant-safe option at the floor."""
    questions = [q if isinstance(q, str) else json.dumps(q, ensure_ascii=False) for q in brainstorm['unresolved_questions']]
    answer = model(executor, 'brainstorm',
        'You decide open questions of a planned task so the automatic workflow can continue without the owner. Read '
        'CLAUDE.md (business invariants win), the task brief, the brainstorm and the relevant source. For EACH question '
        'list 2-4 concrete options with a confidence 0-100 that the option is what the owner/brief intends, and flag any '
        'option that would break a CLAUDE.md invariant (e.g. calling real Zalo in tests/agents, bypassing RLS or the send '
        'queue). Things only the owner can verify (a real Zalo test account) are recorded as owner follow-up while the '
        'work proceeds with FakeChannel. An OPEN item of docs/plan/open-questions.md is never answered here: set '
        '"open_question":"Q-xx" and "blocks_task": true when this task cannot be done without the owner\'s answer, or '
        'false when the task can proceed with that item kept out of scope (then the chosen option says how it is kept '
        'out of scope, never which answer the owner should pick). Return {"decisions":[{"question":"<verbatim>",'
        '"open_question":"","blocks_task":false,"options":[{"answer":"...","confidence":0,"breaks_invariant":false}],'
        '"chosen":"<one option answer verbatim>","rationale":"...","owner_followup":""}]} with exactly one decision per '
        'question, in order; breaks_invariant is required (true/false) on every option.\n'
        + json.dumps({'task': task['id'], 'brief': brief, 'analysis': brainstorm['analysis'], 'questions': questions},
                     ensure_ascii=False),
        run, env, task['complexity'], task['risk'], assessment, name='decide')
    decisions = answer.get('decisions')
    if not isinstance(decisions, list) or len(decisions) != len(questions):
        raise ValueError('brainstorm question decision does not answer every question')
    for question, d in zip(questions, decisions):
        options = d.get('options') if isinstance(d, dict) else None
        if not isinstance(options, list) or not options or not all(
                isinstance(o, dict) and isinstance(o.get('answer'), str) and isinstance(o.get('confidence'), (int, float))
                and 0 <= o['confidence'] <= 100 for o in options):
            raise ValueError('brainstorm question decision has malformed options')
        if not all(isinstance(o.get('breaks_invariant'), bool) for o in options):
            raise ValueError('brainstorm question decision lacks the invariant flag on an option')
        if d.get('open_question') and d.get('blocks_task') is not False:
            raise ValueError('brainstorm question is open item %s of open-questions.md: the owner answers it'
                             % str(d['open_question'])[:20])
        safe = [o for o in options if o['breaks_invariant'] is False]
        best = max((o['confidence'] for o in safe), default=-1)
        chosen = next((o for o in safe if o['answer'] == d.get('chosen')), None)
        if best < DECISION_FLOOR or chosen is None or chosen['confidence'] < best - 10:
            raise ValueError('brainstorm question needs the owner: no invariant-safe option at %d%% (%s)'
                             % (DECISION_FLOOR, question[:160]))
        d['question'], d['confidence'] = question, chosen['confidence']
    lines = ['## %s: Jev tự quyết câu hỏi brainstorm (owner-spot-check)' % task['id'], '']
    for i, d in enumerate(decisions, 1):
        lines += ['%d. %s' % (i, d['question']),
                  '   - Chọn (%d%%): %s' % (d['confidence'], d['chosen']),
                  '   - Phương án khác: %s' % '; '.join('%s (%d%%%s)' % (o['answer'], o['confidence'],
                      ', phạm bất biến' if o.get('breaks_invariant') else '') for o in d['options']
                      if o['answer'] != d['chosen']),
                  '   - Lý do: %s' % d.get('rationale', '')]
        if d.get('open_question'):
            lines.append('   - Câu hỏi mở %s của chủ dự án: KHÔNG trả lời, task giữ ngoài phạm vi'
                         % str(d['open_question'])[:20])
        if d.get('owner_followup'):
            lines.append('   - Chủ dự án kiểm sau: %s' % d['owner_followup'])
    text = '\n'.join(lines) + '\n\n'
    (run/'decisions.md').write_text(text, encoding='utf-8')
    sprint = executor.directory.parent
    mark = '<!-- jev-decisions %s %s -->\n' % (task['id'], run.name)   # a re-run of the same job never duplicates
    for name, lead in (('jev-decisions.md', ''), ('OWNER-REPORT.md', '\n')):
        file = sprint/name
        if not (file.exists() and mark in file.read_text(encoding='utf-8')):
            with open(file, 'a', encoding='utf-8') as out:
                out.write(lead + mark + text)
    return {**brainstorm, 'unresolved_questions': [], 'decided_questions': decisions}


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
        if not result.get('analysis') or not isinstance(result.get('unresolved_questions'), list):
            raise ValueError('brainstorm returned no analysis')
        if result['unresolved_questions']:
            result = decide(executor, task, brief, result, run, env, assessment)
        write_json(run/'brainstorm.json', result)
        return {'outcome': 'success', 'analysis_ref': {'path': str((run/'brainstorm.json').relative_to(executor.root)),
                                                     'sha256': digest((run/'brainstorm.json').read_bytes())}}
    if kind == 'plan':
        analysis = state['jobs'][task['id']+':brainstorm']['receipt']['analysis_ref']
        request = plan_request(task, brief, read_json(reference(executor.root, analysis)))
        result = model(executor, 'plan', request, run, env, task['complexity'], task['risk'], assessment)
        prepared = prepare(executor.root, executor.directory, task, result)
        # Plan repair loop (owner decision 14/12/2026, like the legacy plan review -> fix): a draft check finds what the
        # independent plan_check would reject and the planner revises, at most PLAN_REPAIRS times. plan_check stays the
        # independent final word; a plan still rejected here goes to it unchanged and escalates there.
        for round_ in range(1, PLAN_REPAIRS + 1):
            try:
                check = model(executor, 'review', check_request(executor.root, brief, read_json(reference(executor.root,
                              prepared['plan_ref'])), prepared['plan_sha256'], red=bool(task.get('red_checkpoint'))), run, env, task['complexity'], task['risk'],
                               name='draft-check%d' % round_)
            except QuotaExhausted:
                raise
            except (ValueError, KeyError, TypeError):
                break
            findings = check.get('findings') if isinstance(check.get('findings'), list) else None
            if check.get('verdict') == 'approve' and findings == []:
                break
            write_json(run/('draft-findings%d.json' % round_), {'verdict': check.get('verdict'), 'findings': findings})
            try:   # a broken revision keeps the last valid plan: plan_check still decides on it
                revised = model(executor, 'plan', request + '\nRevise your previous plan so that every finding below is '
                                'resolved (keep everything else). Previous plan and findings:\n' + json.dumps(
                                    {'previous': result, 'findings': findings}, ensure_ascii=False),
                                run, env, task['complexity'], task['risk'], assessment, name='replan%d' % round_)
                prepared, result = prepare(executor.root, executor.directory, task, revised), revised
            except QuotaExhausted:
                raise
            except (ValueError, KeyError, TypeError):
                break
        # The last revision is not draft-checked again: the independent plan_check is its check.
        return {'outcome': 'success', **prepared}
    planned = state['jobs'][task['id']+':plan']['receipt']
    prepared = read_json(reference(executor.root, planned['plan_ref']))
    if policy_hash(prepared) != planned['plan_sha256']:
        raise ValueError('prepared plan content hash mismatch')
    if kind == 'plan_check':
        result = model(executor, 'review', check_request(executor.root, brief, prepared, planned['plan_sha256'], red=bool(task.get('red_checkpoint'))), run, env,
                       task['complexity'], task['risk'])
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
