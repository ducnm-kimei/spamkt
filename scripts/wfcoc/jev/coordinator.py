"""On-demand native task wake through the real oc-backend and job supervisor."""
import json
import os
import re
from pathlib import Path
import subprocess
import time

from .artifacts import write_json
from .controller import Controller
from .executor import Executor
from .jobs import Supervisor, safe_env
from .sessions import MAX_PACKET_BYTES, SessionRegistry, data_identity, native_session_exists
from .engine import settings


def session_exists(sid, version):
    """Probe one retained native SID with the PATH binary this module launches."""
    return native_session_exists(sid, version, 'opencode')


def native_route(root, cfg, target=None):
    """Resolve the primary route of the task-local coordinator."""
    model, provider = os.environ.get('COOK2_OC_ORCH_MODEL', ''), os.environ.get('COOK2_OC_ORCH_PROVIDER', '')
    marker = Path(root)/'.cook2'/target/'oc-orchestrator-model' if target else None
    if not model and not provider and marker and marker.exists():
        lines = marker.read_text().splitlines()
        model, provider = (lines + ['', ''])[:2]
    if model or provider:
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]*', model) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', provider):
            raise ValueError('coordinator pin requires both model and provider identifiers')
        return provider, model
    profile = cfg.get('coordinator_profile')
    if profile:
        from .artifacts import read_json
        profiles = read_json(Path(root)/'scripts/wfcoc/policy.json')['jev_profiles']
        selected = profiles.get(profile, {})
        if profile not in ('go_flash', 'go_glm53', 'openai_sol') or selected.get('reserve_only'):
            raise ValueError('native coordinator requires a catalogued ordinary OpenCode profile')
        return selected['provider'], selected['model']
    return subprocess.check_output(['python3', str(Path(root)/'scripts/workflow-stable/model.py'),
                                    'oc', 'orchestrator'], text=True).split()


def available_native_route(root, primary, state, now):
    from .availability import unavailable_facts
    from .quota import provider_hold

    quota = unavailable_facts(state, now, purpose='leader')
    def confirmed(route):
        return max(quota.get(route, 0), provider_hold(route[0], now, quota_only=True)) > now

    primary = tuple(primary)
    primary_until = max(quota.get(primary, 0), provider_hold(primary[0], now))
    if primary_until <= now:
        return primary, 0
    policy = json.loads((Path(root)/'scripts/wfcoc/policy.json').read_text())
    reserve = {(p['provider'], p['model']) for p in policy['jev_profiles'].values() if p.get('fallback_only')}
    ordinary_exhausted = confirmed(primary)
    retry_at = primary_until
    for provider, model in policy['roles']['orchestrate']['fallback']:
        if policy['providers'][provider] != 'opencode' or (provider, model) == primary:
            continue
        if (provider, model) in reserve and not ordinary_exhausted:
            continue
        until = max(quota.get((provider, model), 0), provider_hold(provider, now))
        if until <= now:
            return (provider, model), 0
        retry_at = min(retry_at, until)
        ordinary_exhausted = ordinary_exhausted and confirmed((provider, model))
    return primary, retry_at


REVIEWED = {'spec': 'review_markdown', 'review': 'review_markdown', 'security': 'review_markdown', 'risk': 'risk_json'}
EXCERPT_BUDGETS = (2048, 1024, 512, 0)   # bytes of reviewer prose per packet, largest first that fits
PACKET_ENVELOPE = 512                    # room for the registry's own packet fields (task/case id, mode, last_consumed)
TRAILER_KEYS = ('Reviewer', 'Reviewed-SHA', 'Verdict', 'Findings', 'Kết luận')
RUN_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,79}')


def _utf8_prefix(text, budget):
    """Longest prefix of ``text`` within ``budget`` UTF-8 bytes, cut at a line end when one is available."""
    data = text.encode()
    if len(data) <= budget:
        return text
    cut = data[:max(budget, 0)].decode('utf-8', 'ignore')
    return cut[:cut.rfind('\n')] if '\n' in cut else cut


def _evidence_reference(root, directory, evidence, kind, text):
    """``{path, sha256}`` of the job's own evidence file, only when it is exactly the durable receipt text.

    The path is built from fixed parts and a plain run identifier (never a path from the receipt), must stay a regular
    non-symlink file under the state directory, and must hash to ``text + "\\n"`` (what ``production.review`` writes)."""
    from .context import digest
    run_id = evidence.get('run_id')
    if not isinstance(run_id, str) or not RUN_ID.fullmatch(run_id) or digest(text.encode()) != evidence.get('markdown_sha256'):
        return None
    try:
        path = directory
        for part in ('jobs', run_id, 'evidence-%s.md' % kind):
            path = path/part
            if path.is_symlink():
                return None
        if not path.is_file() or path.stat().st_size > 1024 * 1024:
            return None
        data = path.read_bytes()
        if data != (text + '\n').encode():
            return None
        return {'path': str(path.relative_to(root)), 'sha256': digest(data)}
    except (OSError, ValueError):
        return None


def packet_case(root, directory, case, budget=EXCERPT_BUDGETS[0], *, jobs=None):
    """Decision-focused copy of ``case`` for the coordinator packet (the durable case is never changed).

    Only a reviewed-publication receipt (spec/review/security markdown, risk JSON) is projected: its verbose prose is
    replaced by a bounded excerpt (verbatim head, then the reviewer's decision trailer) with the exact byte length,
    SHA-256 and, when verified, the job evidence artifact. Every other field, including the evidence provenance, is
    forwarded unchanged. Any other case is returned as is, so an oversized one still fails closed at the registry."""
    import copy
    from .context import digest
    holder = case.get('evidence') if isinstance(case, dict) else None
    receipt = holder.get('receipt') if isinstance(holder, dict) else None
    evidence = receipt.get('evidence') if isinstance(receipt, dict) else None
    kind = evidence.get('kind') if isinstance(evidence, dict) else None
    field = REVIEWED.get(kind) if isinstance(kind, str) else None
    if not field or not isinstance(receipt.get(field), str):
        return case
    job_id = case.get('job_id')
    job = (jobs or {}).get(job_id, {}) if isinstance(job_id, str) else {}
    if (job.get('kind') != kind or evidence.get('job_id') != job_id
            or not job.get('run_id') or evidence.get('run_id') != job['run_id']):
        return case
    text = receipt[field]
    size = len(text.encode())
    if size <= budget:
        excerpt = text
    else:
        lines = text.splitlines()
        separators = [i for i, line in enumerate(lines) if line == '---']
        final_block = lines[separators[-1] + 1:] if separators else []
        trailer = [line for line in final_block if line.split(': ', 1)[0] in TRAILER_KEYS and ': ' in line]
        tail = '\n…\n' + '\n'.join(trailer) if trailer else '\n…'
        excerpt = _utf8_prefix(text, budget - len(tail.encode())) + tail
        if len(excerpt.encode()) > budget:
            excerpt = _utf8_prefix(text, budget)
    projected = copy.deepcopy(case)
    out = projected['evidence']['receipt']
    del out[field]
    out[field + '_projection'] = {
        'excerpt': excerpt, 'truncated': size > budget, 'bytes': size, 'sha256': digest(text.encode()),
        'reference': _evidence_reference(Path(root), Path(directory), evidence, kind, text),
        'durable_source': 'state_reference: cases[id=%s].evidence.receipt.%s' % (case.get('id'), field)}
    return projected


def cleanup(registry):
    for request in registry.cleanup_requests():
        if request['compat']['data_dir_identity'] != data_identity(request['compat']['provider']):
            continue  # do not delete a SID in another login/data directory
        result = subprocess.run(['opencode', 'session', 'delete', request['sid']],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=30)
        if result.returncode == 0:
            registry.deleted(request['sid'])


def adopt(root, target, log):
    root, log = Path(root).resolve(), Path(log).absolute()
    base = root/'.cook2'/target/'runner/oc'
    if log.is_symlink() or log.parent != base or not log.name.startswith('oc-') or log.suffix != '.jsonl':
        raise ValueError('bootstrap must use this target runner native log')
    events = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
    sids = {e['sessionID'] for e in events if e.get('sessionID')}
    if len(sids) != 1:
        raise ValueError('bootstrap did not identify one native coordinator')
    from .artifacts import read_json
    identity = read_json(log.with_suffix('.identity.json'))
    compat = {'backend': 'opencode', **identity,
              'version': subprocess.check_output(['opencode', '--version'], text=True).strip(),
              'data_dir_identity': data_identity(identity['provider'])}
    SessionRegistry(root/'.cook2'/target/'jev/sessions', target).bootstrap(sids.pop(), compat, events)


def apply_directive(root, directory, native):
    """Native prose is data. Only exact episode-bound, independently checked repairs apply."""
    from .artifacts import read_json
    from .semantic import check_patch
    from .repair import publish
    root, directory = Path(root).resolve(), Path(directory).resolve()
    controller = Controller(root, directory)
    view = controller.read()
    case = view.get('case')
    run = directory/'coordinator-jobs'/native['wake_id']
    receipt = Supervisor(root, directory/'coordinator-jobs').status(native['wake_id'])
    if receipt.get('receipt', {}).get('outcome') != 'succeeded':
        raise ValueError('native directive has no successful supervised turn')
    short = (run/'native-short').read_text().strip()
    events = [json.loads(line) for line in (run/'oc'/(short+'.jsonl')).read_text().splitlines() if line.strip()]
    text = ''.join(e.get('part', {}).get('text', '') for e in events if e.get('type') == 'text')
    result_file = run/'directive-result.json'
    if result_file.exists():
        return read_json(result_file)
    packet = json.loads((run/'packet.txt').read_text())
    if not case or case['id'] != packet['case_id'] or case['plan_revision'] != packet['revision']:
        raise ValueError('native directive no longer belongs to the current case/revision')
    try:
        directive = json.loads(text)
        if (set(directive) != {'case_id', 'plan_revision', 'directive', 'trigger', 'candidate'}
                or directive['case_id'] != case['id'] or directive['plan_revision'] != case['plan_revision']):
            raise ValueError('native directive identity/schema mismatch')
        action = directive['directive']
        if action == 'patch':
            check_dir = run/'content-check'
            check_dir.mkdir(exist_ok=True)
            candidate = directive['candidate']
            check_file = check_dir/'approval.json'
            if check_file.exists():
                approval = read_json(check_file)
            else:
                env = {k: v for k, v in os.environ.items() if not k.startswith(('COOK2_', 'COOK3_', 'WFC_'))
                       and k not in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE')}
                approval = check_patch(Executor(root, directory), candidate, check_dir, env)
                write_json(check_file, approval)
            updated = publish(controller, view['revision'], candidate, approval)
        else:
            if directive['candidate'] is not None:
                raise ValueError('non-patch directive cannot carry candidate content')
            updated = controller.resolve_case(case['id'], action, view['revision'], directive['trigger'])
        result = {'applied': True, 'directive': action, 'state_revision': updated['revision']}
    except (ValueError, KeyError, TypeError) as exc:
        # One episode/turn stays consumed; a malformed answer must not cause paid polling.
        result = {'applied': False, 'reason': str(exc), 'case_id': case['id']}
    write_json(result_file, result)
    return result


TURN_OK = ('succeeded', 'stopped', 'cancelled')   # a deliberate stop/cancel is not a failure; success is applied, not halted


def halt_failed_wake(root, directory, native):
    """A completed native turn that failed or timed out is TERMINAL for its episode: record why and escalate the delivered case.

    Without this the same case/revision keeps returning the same consumed wake id (``decide_wake`` is idempotent per
    case/revision), the finished failure reconciles again, no directive is ever applied and the runner idles forever with
    nobody told. Escalation halts automation (``Controller.choose``) exactly as the existing ``escalate`` directive does: it
    never starts another turn (no paid retry), changes no route/model and never downgrades below policy. The cause comes from
    the supervised receipt and the CLI's own structured error fact only, never from model prose. Idempotent per wake id: the
    durable ``terminal.json`` is written once, a repeated or crash-resumed call escalates the case at most once."""
    from .artifacts import read_json
    from .state import Conflict, Store
    root, directory = Path(root).resolve(), Path(directory).resolve()
    run = directory/'coordinator-jobs'/native['wake_id']
    controller = Controller(root, directory)
    view = controller.read()
    case = view.get('case')
    record_file = run/'terminal.json'
    if record_file.exists():
        record = read_json(record_file)
    else:
        packet = json.loads((run/'packet.txt').read_text())
        if not case or case['id'] != packet['case_id'] or case['plan_revision'] != packet['revision']:
            raise ValueError('terminal native failure no longer belongs to the current case/revision')
        fact = (Store(directory).read().get('events', {}).get('model-availability:%s:1' % native['wake_id']) or {}).get('payload', {})
        record = {'schema_version': 1, 'wake_id': native['wake_id'], 'case_id': case['id'], 'plan_revision': case['plan_revision'],
                  'outcome': native['outcome'], 'failure_class': fact.get('failure_class') or
                  {'timed_out': 'timeout'}.get(native['outcome'], 'execution'),
                  'reason': fact.get('reason'), 'http_status': fact.get('http_status')}
        write_json(record_file, record)
    if case and case['id'] == record['case_id'] and case['plan_revision'] == record['plan_revision']:
        try:
            controller.resolve_case(case['id'], 'escalate', view['revision'])
        except Conflict:
            pass   # raced with another resolver: the next read decides, never a second wake
    return record


def halt_record(directory, case_id):
    """The terminal-failure record of the native turn that escalated ``case_id``, else None."""
    from .artifacts import read_json
    for file in sorted((Path(directory)/'coordinator-jobs').glob('*/terminal.json')):
        try:
            record = read_json(file)
        except (OSError, ValueError):
            continue
        if isinstance(record, dict) and record.get('case_id') == case_id:
            return record
    return None


def native_events(run):
    """Top-level JSON objects of this run's native CLI stdout (its own event stream)."""
    short_file = run/'native-short'
    logs = [run/'oc'/(short_file.read_text().strip()+'.jsonl')] if short_file.exists() else list((run/'oc').glob('oc-*.jsonl'))
    events = []
    for log in logs:
        for line in log.read_text().splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                events.append(event)
    return events


def native_error(events):
    """(class, reason, http_status) of the last top-level ``{"type":"error"}`` event, else None.

    Same trusted channel and field reading as opencode.sh ``error_event``: only the CLI's own error event counts. Model prose
    (``text`` events), tool output and any JSON quoted inside them are nested under other event types and never evidence."""
    from .availability import classify_message
    last = None
    for event in events:
        if event.get('type') != 'error':
            continue
        error = event.get('error') if isinstance(event.get('error'), dict) else {}
        data = error.get('data') if isinstance(error.get('data'), dict) else {}
        parts = [x for x in (data.get('message'), error.get('message'), error.get('name')) if isinstance(x, str)]
        if isinstance(data.get('responseBody'), str):
            parts.append(data['responseBody'][:2000])
        status = next((v for src in (data, error) for key in ('statusCode', 'status')
                       for v in (src.get(key),) if type(v) is int), None)
        cls, reason = classify_message(status, ' '.join(parts))
        last = (cls, reason, status)
    return last


def report_native(directory, run_id, receipt, events, provider, model):
    """Report one finished native turn to Jev through ``availability.record`` (idempotent per wake id).

    Returns 'none' (nothing to report), 'recorded', 'exists' (duplicate reconcile), 'disabled' or 'unrecorded'.
    Evidence is the supervised receipt (time limit) and the CLI's own structured error event only. Unknown failures
    are informational (``acked``): they never wake a paid turn, and no route is changed or downgraded (the fact carries
    ``never_downgrade`` so a quota stays pending for a decision instead of being switched around)."""
    from .availability import record
    from .state import Conflict
    outcome = receipt.get('outcome')
    if outcome in ('stopped', 'cancelled'):
        return 'none'                       # a deliberate stop is not a model fact
    if outcome == 'timed_out':
        fact = {'failure_class': 'timeout', 'reason': 'time_limit', 'reconcile_required': True}
    else:
        found = native_error(events)
        if found:
            fact = {'failure_class': found[0], 'reason': found[1], 'http_status': found[2]}
        elif outcome in ('failed', 'spawn_failed'):
            fact = {'failure_class': 'execution', 'reason': 'exit_nonzero' if outcome == 'failed' else 'error'}
        else:
            return 'none'
    fact.update(provider=provider, backend='opencode', model=model, role='coordinator', never_downgrade=True)
    try:
        return record(directory, run_id, 1, fact)
    except (OSError, ValueError, Conflict):   # accounting must not turn a finished turn into a crash
        return 'unrecorded'


def report_completed(root, directory, run_id, supervisor_status=None):
    """Report a COMPLETED native run's own failure fact (idempotent per wake id); None when it is not terminal.

    Used by both ``wake`` and the passive ``reconcile`` (rollback), so there is one protocol and one fact per run.
    Only a ``completed`` supervisor state counts: running, submitted and ``reconciliation_required`` (unknown outcome)
    are never turned into a fabricated failure. The route is the run's own persisted intent (provider, model are the last
    two argv). Missing/unreadable evidence or intent is ``unrecorded`` (nothing guessed; a later pass records it)."""
    root, directory = Path(root), Path(directory)
    run = directory/'coordinator-jobs'/run_id
    status = supervisor_status
    if status is None:
        from .jobs import Supervisor
        status = Supervisor(root, directory/'coordinator-jobs').status(run_id)
    if status.get('state') != 'completed':
        return None
    try:
        argv = json.loads((run/'intent.json').read_text())['spec']['argv']
        events = native_events(run)
        provider, model = argv[-2:]
    except (OSError, ValueError, KeyError, TypeError):
        return 'unrecorded'
    return report_native(directory, run_id, status['receipt'], events, provider, model)


def _reconcile(root, directory, run_id, supervisor_status=None):
    root, directory = Path(root).resolve(), Path(directory).resolve()
    run = directory/'coordinator-jobs'/run_id
    # Report first: a malformed log or mixed session must not hide a completed failure.
    availability = report_completed(root, directory, run_id, supervisor_status)
    events = native_events(run)
    sids = {e.get('sessionID') for e in events if e.get('sessionID')}
    if len(sids) > 1:
        raise ValueError('native turn mixed scoped session IDs')
    target = Controller(root, directory).read()['manifest']['target']
    registry = SessionRegistry(directory/'sessions', target)
    if sids and registry.active_episode():
        registry.record_turn(run_id, sids.pop(), events)
    return registry, availability


def reconcile(root, directory, run_id):
    """Passive native accounting also works during rollback and after failed turns (returns the registry)."""
    return _reconcile(root, directory, run_id)[0]


def wake(root, directory, wait=0):
    root, directory = Path(root).resolve(), Path(directory).resolve()
    if not 0 <= wait <= 30:
        raise ValueError('native wait must be 0..30 seconds')
    if (directory/'jobs/draining').exists() or (directory/'coordinator-jobs/draining').exists():
        return {'status': 'paused'}
    Executor(root, directory).preflight()
    controller = Controller(root, directory)
    view = controller.read()
    case = view.get('case')
    if not case or not case.get('delivered') or view['manifest']['kind'] != 'task':
        raise ValueError('native task wake requires a delivered task case')
    cfg = settings(directory)
    if cfg.get('mode') != 'active' or 'phase' not in cfg.get('scopes', []):
        raise ValueError('native wake requires active phase scope')
    target = view['manifest']['target']
    # Keep retention in the path oc_sweep knows, even when state-dir is nested.
    registry = SessionRegistry(root / '.cook2' / target / 'jev/sessions', target)
    primary = native_route(root, cfg, target=target)
    (provider, model), retry_at = available_native_route(root, primary, view, controller.clock())
    if retry_at and not registry.active_episode():
        return {'status': 'waiting_quota', 'retry_at': retry_at}
    version = subprocess.check_output(['opencode', '--version'], text=True).strip()
    compat = {'backend': 'opencode', 'provider': provider, 'model': model, 'version': version,
              'data_dir_identity': data_identity(provider)}
    head_sha = Executor(root, directory).git('rev-parse', 'HEAD')
    branch = Executor(root, directory).git('branch', '--show-current')

    def context(budget):
        return {'goal': 'Resolve this task case only. Do not write product code or publish anything.',
                'plan': {'target': target, 'plan_revision': view['manifest']['plan_revision'],
                         'phases': [{'id': p['id'], 'acceptance': p['acceptance']} for p in view['manifest']['phases']]},
                'current_facts': {'case': packet_case(root, directory, case, budget, jobs=view['jobs']), 'state_revision': view['revision'],
                                  'head_sha': head_sha, 'branch': branch,
                                  'state_reference': str((directory/'state.json').relative_to(root)),
                                  'active_plan': view.get('active_plan')},
                'delta': ['Return ONLY JSON {"case_id":"'+case['id']+'", "plan_revision":'+str(case['plan_revision'])
                          +', "directive":"retry|resume|defer|escalate|fix|patch", "trigger":null, "candidate":null}. '
                          'Use retry only for a diagnosed recoverable in-scope failure; do not invent PASS. '
                          'Do not retry a completed review with findings on unchanged code. '
                          'For an authorized trial PR only, verify findings on the exact code first, then use fix with '
                          'trigger {"reviewed_sha":"<full SHA>","findings":[{"path":"<approved file>",'
                          '"finding":"<accepted defect>","verification":"<file:line, root cause, regression expected>"}]}. '
                          'This routes accepted findings to the writer and invalidates all downstream gates; '
                          'escalate if scope, authorization, ancestry or the finding is unclear. '
                          'Use patch with a full versioned candidate (schema_version,target,base_plan_revision,base_head_sha,'
                          'reason,manifest,contents) only when the approved instructions require repair. '
                          'No new business decisions, scope expansion or bypassing a publication boundary.']}
    # Largest reviewer excerpt whose packet fits; the registry still enforces the 9 KiB cap and fails closed.
    for budget in EXCERPT_BUDGETS:
        packet = context(budget)
        if len(json.dumps(packet, ensure_ascii=False, sort_keys=True).encode()) + PACKET_ENVELOPE <= MAX_PACKET_BYTES:
            break
    # Probe only this retained SID. A missing local session is reseeded on demand;
    # duplicate wake claims still reconcile the original supervised run.
    decision = registry.decide_wake(case['id'], case['plan_revision'], compat, packet,
                                    exists=lambda sid: session_exists(sid, version))
    run_id = decision['wake_id']
    supervisor = Supervisor(root, directory/'coordinator-jobs')
    run = directory/'coordinator-jobs'/run_id
    status = supervisor.status(run_id)
    if status['state'] in ('absent', 'submitted'):
        intended = (decision['compat']['provider'], decision['compat']['model'])
        # A staged wake is immutable. A fresh quota snapshot can defer or hand back before a model is called.
        current, retry_at = available_native_route(root, primary, controller.read(), controller.clock())
        if retry_at:
            return {'status': 'waiting_quota', 'retry_at': retry_at}
        if intended != current:
            return {'status': 'native_route_changed', 'wake_id': run_id}
    if status['state'] == 'absent':
        provider, model = decision['compat']['provider'], decision['compat']['model']
        # Intent is committed before spawning. Duplicate wake claims reconcile the
        # same run; a dead worker's ambiguous effects never launch a second turn.
        supervisor.submit(run_id, ['/bin/bash', str(root/'scripts/wfcoc/jev-wake.sh'),
                                    str(root), str(run), target, str(run/'packet.txt'), decision['sid'] or '',
                                    provider, model],
                          str(root), timeout=180,
                          # Persisted where a writer can read it: nonsecret allow-list only. The native launch
                          # (oc_start) resolves its own key file and the account login under HOME/XDG itself.
                          env=safe_env(os.environ, native=True), native=True)
        (run/'packet.txt').write_text(decision['packet'])
        status = supervisor.start(run_id)
    elif status['state'] == 'submitted':
        if not (run/'packet.txt').is_file():
            raise ValueError('interrupted native packet staging; reconcile before starting')
        status = supervisor.start(run_id)
    if status['state'] == 'running' and wait:
        status = supervisor.wait(run_id, wait)
    availability = None
    if status['state'] == 'completed':
        registry, availability = _reconcile(root, directory, run_id, status)
        if status['receipt']['outcome'] == 'succeeded' and not registry.retained_ids():
            raise ValueError('native wake did not return a scoped session')
        cleanup(registry)
    return {'status': status['state'], 'outcome': status.get('receipt', {}).get('outcome'),
            'wake_id': run_id, 'action': decision['action'], 'availability': availability,
            'session_ids': registry.retained_ids(), 'usage': registry.usage(), 'evidence': str(run)}
