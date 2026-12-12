"""On-demand native task wake through the real oc-backend and job supervisor."""
import json
import os
from pathlib import Path
import subprocess
import time

from .artifacts import write_json
from .controller import Controller
from .executor import Executor
from .jobs import Supervisor
from .sessions import SessionRegistry
from .engine import settings


def data_identity(provider):
    from .context import digest
    path = Path(os.environ.get('XDG_DATA_HOME', str(Path.home()/'.local/share')))/'opencode'
    # Compare credential/account provenance without persisting credentials. A changed
    # login is incompatible and reseeds only on the next genuine wake.
    try:
        account = json.loads((path/'auth.json').read_text()).get(provider)
    except (OSError, ValueError):
        account = None
    return digest(json.dumps({'directory': str(path), 'account': account}, sort_keys=True).encode())


def native_route(root, cfg):
    """Explicit task-local coordinator route; never select reserve or an unrelated session."""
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


def reconcile(root, directory, run_id):
    """Passive native accounting also works during rollback and after failed turns."""
    root, directory = Path(root).resolve(), Path(directory).resolve()
    run = directory/'coordinator-jobs'/run_id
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
    sids = {e.get('sessionID') for e in events if e.get('sessionID')}
    if len(sids) > 1:
        raise ValueError('native turn mixed scoped session IDs')
    target = Controller(root, directory).read()['manifest']['target']
    registry = SessionRegistry(directory/'sessions', target)
    if sids and registry.active_episode():
        registry.record_turn(run_id, sids.pop(), events)
    return registry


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
    version = subprocess.check_output(['opencode', '--version'], text=True).strip()
    provider, model = native_route(root, cfg)
    compat = {'backend': 'opencode', 'provider': provider, 'model': model, 'version': version,
              'data_dir_identity': data_identity(provider)}
    packet = {'goal': 'Resolve this task case only. Do not write product code or publish anything.',
              'plan': {'target': target, 'plan_revision': view['manifest']['plan_revision'],
                       'phases': [{'id': p['id'], 'acceptance': p['acceptance']} for p in view['manifest']['phases']]},
              'current_facts': {'case': case, 'state_revision': view['revision'],
                                'head_sha': Executor(root, directory).git('rev-parse', 'HEAD'),
                                'branch': Executor(root, directory).git('branch', '--show-current'),
                                'state_reference': str((directory/'state.json').relative_to(root)),
                                'active_plan': view.get('active_plan')},
              'delta': ['Return ONLY JSON {"case_id":"'+case['id']+'", "plan_revision":'+str(case['plan_revision'])
                        +', "directive":"retry|resume|defer|escalate|patch", "trigger":null, "candidate":null}. '
                        'Use retry only for a diagnosed recoverable in-scope failure; do not invent PASS. '
                        'Use patch with a full versioned candidate (schema_version,target,base_plan_revision,base_head_sha,'
                        'reason,manifest,contents) only when the approved instructions require repair. '
                        'No new business decisions, scope expansion or bypassing a publication boundary.']}
    # Probe only this retained SID. A missing local session is reseeded on demand;
    # duplicate wake claims still reconcile the original supervised run.
    def exists(sid):
        return subprocess.run(['opencode', 'export', sid], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=30).returncode == 0
    decision = registry.decide_wake(case['id'], case['plan_revision'], compat, packet, exists=exists)
    run_id = decision['wake_id']
    supervisor = Supervisor(root, directory/'coordinator-jobs')
    run = directory/'coordinator-jobs'/run_id
    status = supervisor.status(run_id)
    if status['state'] == 'absent':
        # Intent is committed before spawning. Duplicate wake claims reconcile the
        # same run; a dead worker's ambiguous effects never launch a second turn.
        supervisor.submit(run_id, ['/bin/bash', str(root/'scripts/wfcoc/jev-wake.sh'),
                                    str(root), str(run), target, str(run/'packet.txt'), decision['sid'] or '',
                                    provider, model],
                          str(root), timeout=180,
                          env={k: v for k, v in os.environ.items() if not k.startswith(('COOK2_', 'COOK3_', 'WFC_'))
                               and k not in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE')})
        (run/'packet.txt').write_text(decision['packet'])
        status = supervisor.start(run_id)
    elif status['state'] == 'submitted':
        if not (run/'packet.txt').is_file():
            raise ValueError('interrupted native packet staging; reconcile before starting')
        status = supervisor.start(run_id)
    if status['state'] == 'running' and wait:
        status = supervisor.wait(run_id, wait)
    if status['state'] == 'completed':
        registry = reconcile(root, directory, run_id)
        if status['receipt']['outcome'] == 'succeeded' and not registry.retained_ids():
            raise ValueError('native wake did not return a scoped session')
        cleanup(registry)
    return {'status': status['state'], 'outcome': status.get('receipt', {}).get('outcome'),
            'wake_id': run_id, 'action': decision['action'],
            'session_ids': registry.retained_ids(), 'usage': registry.usage(), 'evidence': str(run)}
