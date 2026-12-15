"""Typed exhaustion, bounded Jev recommendations and episode-scoped leader model selection."""
import copy
from datetime import datetime
import os
from pathlib import Path
import time
import uuid
from zoneinfo import ZoneInfo

from . import ledger
from .availability import unavailable, unavailable_facts
from .client import JevError
from .routing import policy_hash
from .state import Conflict, Store


REASON = 'model quota requires leader selection'


def provider_hold(provider, now, *, quota_only=False):
    """Honor the same numeric provider hold as opencode.sh; never propose a route its wrapper will skip."""
    directory = Path(os.environ.get('COOK2_OC_HOLD_DIR', str(Path.home()/'.cache/workflow-stable/oc-hold')))
    file = directory/(provider + '.quota' if quota_only else provider)
    try:
        if file.stat().st_size > 64:
            return 0
        until = int(file.read_text().strip())
    except (OSError, ValueError):
        return 0
    return until if until > now else 0


class QuotaExhausted(ValueError):
    def __init__(self, receipt):
        super().__init__(REASON)
        self.receipt = receipt


def failure(directory, job_id, run_id):
    """Only a durable dispatcher fact of THIS executor run can type a helper failure as quota."""
    events = Store(directory).read().get('events', {})
    matches = [(key, e['payload']) for key, e in events.items()
               if isinstance(e.get('payload'), dict)
               and e['payload'].get('job_id') == job_id and e['payload'].get('job_run_id') == run_id]
    if not matches:
        return None
    key, fact = max(matches, key=lambda item: item[1]['observed_at'])
    if any(p.get('failure_class') != 'quota' and p['observed_at'] >= fact['observed_at'] for _, p in matches):
        return None
    return {'outcome': 'quota', 'reason': REASON, 'event_id': key, 'availability': fact}


def bind_preflight(source, directory, job_id, run_id, role, skipped, now):
    """A dispatcher skipped every permitted route on durable quota facts: bind those facts to this job without a call."""
    state = Store(source).read()
    gone = unavailable_facts(state, now)
    if not skipped or any((r['provider'], r['model']) not in gone for r in skipped):
        raise ValueError('preflight exhaustion lacks current availability evidence')
    route = min(skipped, key=lambda r: gone[(r['provider'], r['model'])])
    matches = [(key, e['payload']) for key, e in state['events'].items() if isinstance(e.get('payload'), dict)
               and e['payload'].get('failure_class') == 'quota'
               and e['payload'].get('provider') == route['provider']
               and (e['payload'].get('model') == route['model'] or (
                   route['provider'] == 'opencode-go' and e['payload'].get('reason') == 'leader_reserve'))]
    source_id, fact = max(matches, key=lambda item: item[1].get('observed_at', 0))
    payload = {**fact, 'source_model': fact['model'], 'model': route['model'],
               'job_id': job_id, 'job_run_id': run_id, 'role': role,
               'source_event': source_id, 'source_observed_at': fact['observed_at'], 'observed_at': now,
               'expires_at': gone[(route['provider'], route['model'])]}
    Store(directory).event('model-availability:%s:preflight:%s' % (run_id, role), payload)


def legacy_receipt(controller, state, job):
    """Native receipts must bind a generic pre-upgrade failure to a durable quota event."""
    from .artifacts import read_json
    if (not job or job['status'] != 'needs_decision' or job.get('receipt', {}).get('outcome') != 'failed'
            or not job['receipt'].get('reason', '').startswith(('registered helper failed with exit 3', 'dispatcher exited 3;'))):
        return None
    receipts = [read_json(p) for p in (controller.directory/'jobs'/job['run_id']/'model-receipts').glob('*.json')]
    if not receipts:
        return None
    last = max(receipts, key=lambda r: (r.get('started_at', 0), r.get('attempt', 0)))
    if last.get('failure_class') != 'quota' or last.get('exit_code') == 0:
        return None
    key = 'model-availability:%s:%s' % (last.get('run_id'), last.get('attempt'))
    fact = state.get('events', {}).get(key, {}).get('payload', {})
    if fact.get('failure_class') != 'quota' or any(fact.get(k) != last.get(k) for k in ('provider', 'model', 'role')):
        return None
    return {'outcome': 'quota', 'reason': REASON, 'event_id': key, 'availability': fact}


def upgrade_legacy(controller, case_id):
    """Recover pre-upgrade generic exit-3 cases, only when native run receipts prove their quota event."""
    state = controller.read()
    head = state.get('case')
    if not head or head['id'] != case_id or head['reason'] == REASON:
        return False
    job = state['jobs'].get(head.get('job_id'))
    receipt = legacy_receipt(controller, state, job)
    if not receipt:
        return False
    with controller.store._lock():
        current = controller.store._read()
        case = ledger.active(current)
        if not case or case['id'] != case_id or current['revision'] != state['revision']:
            raise Conflict('legacy quota case changed during reconciliation')
        item = current['jobs'][job['id']]
        item.update(receipt=receipt, attempts=max(0, item['attempts']-1),
                    quota_attempts=item.get('quota_attempts', 0)+1)
        case.update(reason=REASON, evidence={'job_id': job['id'], 'receipt': receipt},
                    legacy_quota_recovered_at=controller.clock())
        case['fingerprint'] = policy_hash({'reason': REASON, 'evidence': case['evidence']})
        ledger.sync(current)
        controller.store._write(current)
    return True


def reopen(controller, case_id, revision):
    """Explicit owner resume, not a coordinator directive: retain terminal history and open a proven quota successor."""
    state = controller.read()
    old = next((c for c in state.get('cases', []) if c['id'] == case_id), None)
    if (state['revision'] != revision or state.get('escalated') != case_id or not old
            or old['status'] != 'escalated' or any(j['status'] in ('starting', 'running') for j in state['jobs'].values())):
        raise Conflict('quota resume requires the current terminal case/revision and no in-flight work')
    job = state['jobs'].get(old.get('job_id'))
    receipt = job.get('receipt', {}) if job else {}
    typed = receipt.get('outcome') == 'quota'
    if not typed:
        receipt = legacy_receipt(controller, state, job)
    if not receipt or not receipt.get('availability') or not job or job['status'] != 'needs_decision':
        raise Conflict('terminal failure has no proven quota; no resume was performed')
    with controller.store._lock():
        current = controller.store._read()
        if current['revision'] != revision or current.get('escalated') != case_id:
            raise Conflict('quota case changed before the explicit resume')
        item = current['jobs'][job['id']]
        if not typed:
            item.update(receipt=receipt, attempts=max(0, item['attempts']-1),
                        quota_attempts=item.get('quota_attempts', 0)+1)
        current.pop('escalated')
        successor = ledger.open_case(current, REASON,
            {'job_id': job['id'], 'receipt': receipt, 'reopened_from': case_id}, controller.clock())
        current.setdefault('quota_owner_resumes', []).append({'from': case_id, 'to': successor['id'],
                                                              'at': controller.clock(), 'revision': revision})
        controller.store._write(current)
    return controller.read()


def role_facts(state, job):
    task = next((t for t in state['manifest'].get('tasks', []) if t['id'] == job.get('task')), None)
    phase = next((p for p in state['manifest'].get('phases', []) if p['id'] == job.get('phase')), None)
    facts = task or phase or {}
    shipped = state['jobs'].get(job.get('phase', '') + ':ship', {}).get('receipt') or {}
    approved = facts.get('risk', 'R3')
    risk = max(approved, shipped.get('risk', approved), key=lambda value: int(value[1]))
    return facts.get('complexity', 'high'), risk


def candidates(policy, state, job, role):
    """A leader can select an ordinary role route or an explicitly catalogued equivalent of its pinned floor."""
    cx, risk = role_facts(state, job)
    entry = policy['roles'][role]
    if role == 'review':
        entry = entry[risk]
    elif role in ('brainstorm', 'plan', 'code'):
        entry = entry[cx]
    # Quota does not consume a repair attempt. A pending/failed job's next launch uses attempts,
    # while an already-started/completed launch uses attempts-1 (the launch was counted).
    fix_round = max(0, job['attempts'] - int(job['status'] in ('starting', 'running', 'done')))
    if role == 'code' and (fix_round >= policy['code_escalate_opus_from_fix_round'] or (
            policy.get('code_risk_opus_at') and int(risk[1]) >= int(policy['code_risk_opus_at'][1]))):
        entry = {'default': ['claude', 'opus'], 'never_downgrade': True}
    allowed = {tuple(entry['default']), *(tuple(r) for r in entry.get('fallback', []))}
    equivalents = policy.get('quota_equivalents', {}).get('opus', []) if entry.get('never_downgrade') and role != 'code' else []
    result = {}
    for name, profile in policy['jev_profiles'].items():
        route = (profile['provider'], profile['model'])
        if not profile.get('enabled') or profile.get('reserve_only') or profile.get('rescue_only') or profile['provider'] not in policy['providers']:
            continue
        if (route in allowed or (name in equivalents and role in profile.get('roles', []))) and not any(
                (r['provider'], r['model']) == route for r in result.values()):
            result[name] = {'provider': profile['provider'], 'model': profile['model'],
                            'backend': policy['providers'][profile['provider']]}
    return result


def rescue_candidates(policy, role, state=None, job=None):
    result = {}
    floor = role == 'review_pinned'
    if role == 'code' and job is not None:
        _, risk = role_facts(state, job)
        fix_round = max(0, job['attempts'] - int(job['status'] in ('starting', 'running', 'done')))
        floor = fix_round >= policy['code_escalate_opus_from_fix_round'] or (
            policy.get('code_risk_opus_at') and int(risk[1]) >= int(policy['code_risk_opus_at'][1]))
    for name in policy.get('quota_rescue_profiles', {}).get(role, []):
        if floor and (role == 'code' or name not in policy.get('quota_equivalents', {}).get('opus', [])):
            continue
        profile = policy['jev_profiles'].get(name, {})
        if (profile.get('enabled') and (profile.get('rescue_only') or role in profile.get('quota_rescue_roles', []))
                and role in profile.get('roles', []) + profile.get('quota_rescue_roles', [])
                and profile.get('provider') in policy['providers']):
            result[name] = {'provider': profile['provider'], 'model': profile['model'],
                            'backend': policy['providers'][profile['provider']]}
    return result


def model_question(proposal):
    """Native OpenCode question payload; labels are exact profile IDs, never chat instructions."""
    recommendation = proposal.get('recommendation', {})
    preferred = recommendation.get('choice')
    available = [(name, route) for name, route in proposal['options'].items() if route['available']]
    available.sort(key=lambda item: item[0] != preferred)
    options = []
    for name, route in available:
        description = '%s: %s/%s' % (route['backend'], route['provider'], route['model'])
        if name == preferred:
            description = 'Jev đề xuất — ' + description
        options.append({'label': name, 'description': description})
    options.append({'label': 'WAIT', 'description': 'Chờ quota model đã hết được reset, giữ nguyên công việc.'})
    return {'questions': [{'header': 'Model quota', 'question':
        'Model cho %s đã hết quota. Chọn model để Jev tiếp tục công việc đang dở.' % proposal['role'],
        'multiple': False, 'custom': False, 'options': options}]}


def _dispatch_policy(controller):
    import router
    root = controller.root
    return router.load(root/'scripts/wfcoc/policy.json') if (root/'.git').is_file() else router.load()


def _last_resort_until(policy, options, state, now, fact):
    gone = unavailable_facts(state, now)
    failed = (fact.get('provider'), fact.get('model'))
    gone[failed] = max(gone.get(failed, 0), fact.get('expires_at', 0))
    return min((max(gone.get((r['provider'], r['model']), 0),
                    provider_hold(r['provider'], now, quota_only=True) if r['backend'] == 'opencode' else 0)
                for name, r in options.items() if not policy['jev_profiles'][name].get('fallback_only') and not policy['jev_profiles'][name].get('rescue_only')), default=0)


def recommend(controller, case_id):
    upgrade_legacy(controller, case_id)
    state = controller.read()
    case = state.get('case')
    if not case or case['id'] != case_id or case['reason'] != REASON:
        raise Conflict('model recommendation requires the active quota case')
    policy = _dispatch_policy(controller)
    job = state['jobs'][case['job_id']]
    fact = job['receipt']['availability']
    choices = candidates(policy, state, job, fact['role'])
    ordinary_until = _last_resort_until(policy, choices, state, controller.clock(), fact)
    if ordinary_until > controller.clock():
        choices.update(rescue_candidates(policy, fact['role'], state, job))
    gone = unavailable(controller.directory, controller.clock())
    for route in choices.values():
        until = provider_hold(route['provider'], controller.clock()) if route['backend'] == 'opencode' else 0
        if until:
            gone[(route['provider'], route['model'])] = max(until, gone.get((route['provider'], route['model']), 0))
    # The receipt is sufficient even in an older state without the availability event.
    if fact.get('expires_at', 0) > controller.clock():
        gone[(fact['provider'], fact['model'])] = fact['expires_at']
    options = {name: {**route, 'available': (route['provider'], route['model']) not in gone,
                      'retry_at': gone.get((route['provider'], route['model']))} for name, route in choices.items()}
    if ordinary_until <= controller.clock():
        options = {name: route for name, route in options.items()
                   if not policy['jev_profiles'][name].get('fallback_only') and not policy['jev_profiles'][name].get('rescue_only')}
    eligibility_hash = policy_hash(options)
    if (case.get('model_proposal', {}).get('policy_hash') == policy_hash(policy)
            and case['model_proposal'].get('eligibility_hash') == eligibility_hash):
        return case['model_proposal']
    criteria = {name: 'Continue the exact failed job using this allowed model: ' + str(route)
                for name, route in options.items() if route['available']}
    criteria['WAIT'] = 'Wait until the failed model quota resets; preserve all approved artifacts.'
    request_id = uuid.uuid4().hex
    try:
        decision = controller.client.choose({'target': state['manifest']['target'], 'job_id': job['id'],
                                            'failure': fact, 'allowed_models': options}, criteria,
            'Recommend a permitted replacement for the exhausted model with preference probabilities. '
            'Prefer an available suitable model to waiting. The leader makes the final selection; '
            'never relax review requirements or propose models outside these choices.')
    except JevError:
        decision = {'source': 'unavailable', 'choice': None, 'probabilities': {}, 'usage': None}
    decision.setdefault('probabilities', {})
    ledger.record_request(controller.directory, 'quota_models', request_id, controller.clock(),
                          case_id=case_id, response=decision)
    proposal = {'policy_hash': policy_hash(policy), 'eligibility_hash': eligibility_hash, 'options': options, 'recommendation': decision,
                'request_id': request_id, 'role': fact['role']}
    with controller.store._lock():
        current = controller.store._read()
        head = ledger.active(current)
        if not head or head['id'] != case_id or current['jobs'][job['id']].get('run_id') != job['run_id']:
            raise Conflict('quota case changed during recommendation')
        head['model_proposal'] = proposal
        ledger.sync(current)
        controller.store._write(current)
    return proposal


def resolve(controller, state, case_id, directive, trigger, now):
    head = ledger.active(state)
    if not head or head['id'] != case_id or not head['delivered'] or head['reason'] != REASON:
        raise Conflict('only the delivered quota case accepts a model decision')
    job = state['jobs'][head['job_id']]
    if job['status'] != 'needs_decision' or job.get('receipt', {}).get('outcome') != 'quota':
        raise Conflict('model selection requires the exact exhausted job')
    fact = job['receipt']['availability']
    if directive == 'wait_quota':
        if trigger is not None:
            raise Conflict('quota wait uses the recorded expiry, not a caller deadline')
        job.update(status='waiting_quota', retry_at=max(now, fact['expires_at']))
        job.pop('model_selection', None)
    else:
        proposal = head.get('model_proposal', {})
        policy = _dispatch_policy(controller)
        if not isinstance(trigger, dict) or set(trigger) != {'profile'}:
            raise Conflict('model selection requires exactly {profile}')
        profile = trigger['profile']
        options = candidates(policy, state, job, fact['role'])
        ordinary_until = _last_resort_until(policy, options, state, now, fact)
        options.update(rescue_candidates(policy, fact['role'], state, job))
        if proposal.get('policy_hash') != policy_hash(policy) or profile not in options or profile not in proposal.get('options', {}):
            raise Conflict('leader must select a proposed model under the current policy')
        if (policy['jev_profiles'][profile].get('fallback_only') or profile in rescue_candidates(policy, fact['role'], state, job)) and ordinary_until <= now:
            raise Conflict('final fallback requires current quota evidence for every earlier model')
        route = options[profile]
        until = unavailable_facts(state, now).get((route['provider'], route['model']), 0)
        if route['backend'] == 'opencode':
            until = max(until, provider_hold(route['provider'], now))
        if (route['provider'], route['model']) == (fact['provider'], fact['model']):
            until = max(until, fact.get('expires_at', 0))
        if until > now:
            raise Conflict('selected model is still exhausted; select another or wait_quota')
        job.update(status='pending', model_selection={'profile': profile, 'role': fact['role'],
            'policy_hash': policy_hash(policy), 'case_id': case_id, 'plan_revision': state['manifest']['plan_revision']})
    head.update(status='resolved', resolution={'directive': directive, 'selection': copy.deepcopy(trigger),
                                               'at': now, 'state_revision': state['revision']})
    job['quota_resume_from'] = job['run_id']
    if job['receipt'].get('event_id') in state['events']:
        state['events'][job['receipt']['event_id']]['status'] = 'acked'
    job.pop('receipt', None)
    ledger.sync(state)


def selected(policy, directory, job_id, role, now=None):
    state = Store(directory).read()
    job = state.get('jobs', {}).get(job_id, {})
    selection = job.get('model_selection') or {}
    if selection.get('role') != role:
        return None
    if (selection.get('policy_hash') != policy_hash(policy)
            or selection.get('plan_revision') != state.get('manifest', {}).get('plan_revision')):
        raise ValueError('leader model selection is stale')
    case = next((c for c in state.get('cases', []) if c['id'] == selection['case_id']), {})
    if (case.get('status') != 'resolved' or case.get('job_id') != job_id
            or case.get('resolution', {}).get('directive') != 'select_model'):
        raise ValueError('model selection lacks a resolved leader quota case')
    profile = selection['profile']
    options = candidates(policy, state, job, role)
    rescue = rescue_candidates(policy, role, state, job)
    route = options.get(profile) or rescue.get(profile)
    if route and profile not in options:
        route = {**route, 'rescue_profile': profile}
    if not route:
        raise ValueError('selected model is no longer permitted for this role')
    if policy['jev_profiles'][profile].get('fallback_only') or profile in rescue:
        fact = case.get('evidence', {}).get('receipt', {}).get('availability', {})
        now = time.time() if now is None else now
        until = _last_resort_until(policy, options, state, now, fact)
        if until <= now:
            return None
        route['last_resort_until'] = until
    return route


def board(state):
    """Read-only projection: a live runner is not proof that a model job is making progress."""
    if 'manifest' not in state:
        return ''
    lines = ['### Jev %s: %s' % (state['manifest']['target'], state['status']),
             '| Job | Trạng thái | Model được leader chọn | Chạy lại (giờ Việt Nam) |',
             '| --- | --- | --- | --- |']
    for name, job in state['jobs'].items():
        if job['status'] in ('pending', 'done', 'skipped'):
            continue
        retry = job.get('retry_at')
        at = datetime.fromtimestamp(retry, ZoneInfo('Asia/Ho_Chi_Minh')).isoformat() if retry is not None else '-'
        lines.append('| %s | %s | %s | %s |' % (name, job['status'],
                     job.get('model_selection', {}).get('profile', '-'), at))
    case = state.get('case')
    if case:
        lines += ['', '- Case `%s`: %s' % (case['id'], case['reason'])]
        fact = case.get('evidence', {}).get('receipt', {}).get('availability') or {}
        if fact:
            lines.append('- Hết quota: %s/%s; reset dự kiến (giờ Việt Nam): %s' % (fact['provider'], fact['model'],
                         datetime.fromtimestamp(fact['expires_at'], ZoneInfo('Asia/Ho_Chi_Minh')).isoformat()))
        proposal = case.get('model_proposal') or {}
        for name, route in proposal.get('options', {}).items():
            p = proposal.get('recommendation', {}).get('probabilities', {}).get(name)
            lines.append('  - %s: %s; %s' % (name, 'khả dụng' if route['available'] else 'hết quota',
                         'ưu tiên %.1f%%' % (100*p) if p is not None else 'chưa có tỷ lệ Jev'))
    return '\n'.join(lines)
