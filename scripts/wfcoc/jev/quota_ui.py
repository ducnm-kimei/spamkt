"""Ask through the retained OpenCode leader; only native tool answers authorize a quota recovery."""
import base64
import json
import os
from pathlib import Path
import time
from urllib.parse import urlencode, urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import hashlib
import subprocess
import fcntl
from urllib.error import HTTPError

from .artifacts import read_json, write_json
from . import ledger, production
from .manifest import ID
from .state import Store
from .quota import REASON, model_question, provider_hold
from .availability import unavailable_facts
from .state import Conflict


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, url):
        return None


class OpenCode:
    def __init__(self, root):
        self.root = str(root)
        self.url = os.environ.get('COOK2_OC_SERVER_URL', 'http://127.0.0.1:4096').rstrip('/')
        parsed = urlparse(self.url)
        if (parsed.scheme != 'http' or parsed.hostname not in ('127.0.0.1', 'localhost', '::1')
                or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment):
            raise ValueError('model question requires a local OpenCode server')
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def __call__(self, method, path, body=None):
        separator = '&' if '?' in path else '?'
        headers = {'Content-Type': 'application/json'}
        if os.environ.get('OPENCODE_SERVER_PASSWORD'):
            pair = os.environ.get('OPENCODE_SERVER_USERNAME', 'opencode') + ':' + os.environ['OPENCODE_SERVER_PASSWORD']
            headers['Authorization'] = 'Basic ' + base64.b64encode(pair.encode()).decode()
        request = Request(self.url + path + separator + urlencode({'directory': self.root}),
                          data=None if body is None else json.dumps(body).encode(), method=method,
                          headers=headers)
        with self.opener.open(request, timeout=5) as response:
            raw = response.read(4_000_001)
        if len(raw) > 4_000_000:
            raise ValueError('oversized OpenCode question response')
        return json.loads(raw) if raw else None


def parent_directory(controller, state):
    task = state['manifest']['target']
    origin = state['parent_origin']
    target = origin['parent_target']
    if not ID.fullmatch(target) or not task.startswith(target + '-'):
        raise ValueError('quota question parent is not the task sprint')
    main_entry = subprocess.check_output(
        ['git', 'worktree', 'list', '--porcelain'], cwd=controller.root,
        env=production.scrubbed_env(), text=True, timeout=5).splitlines()[0]
    main = Path(main_entry.removeprefix('worktree ')).resolve()
    expected = main.with_name(main.name + '-cook2-' + target.lower()) / '.cook2' / target / 'jev'
    if Path(origin['parent_directory']).resolve() != expected:
        raise ValueError('quota question parent does not match the sprint worktree')
    parent = Store(expected).read()
    spawn = parent.get('jobs', {}).get(task + ':spawn', {})
    if (parent.get('manifest', {}).get('target') != target or not parent['manifest']['execution_authorized']
            or spawn.get('run_id') != origin.get('spawn_run_id') or not spawn.get('run_id')
            or spawn.get('status') not in ('starting', 'running', 'done')):
        raise ValueError('quota question parent has no authorized spawn of this task')
    return expected, target


def save_question(controller, case_id, record, previous=None):
    with controller.store._lock():
        current = controller.store._read()
        case = ledger.active(current)
        if not case or case['id'] != case_id or case.get('native_model_question') != previous:
            raise Conflict('quota question changed before admission')
        case['native_model_question'] = record
        ledger.sync(current)
        controller.store._write(current)


def question_model(session, state, now, policy=None):
    """The leader's form is a coordinator turn and can spend its Go reserve."""
    if policy is None:
        import router
        policy = router.load()
    current = session['compat']
    routes = [(current['provider'], current['model']), *map(tuple, policy['roles']['orchestrate']['fallback'])]
    gone = unavailable_facts(state, now, purpose='leader')
    for provider, model in dict.fromkeys(routes):
        if (((provider, model) == routes[0] or policy['providers'].get(provider) == 'opencode')
                and (provider, model) not in gone
                and not provider_hold(provider, now)):
            return {'providerID': provider, 'modelID': model}
    raise ValueError('no OpenCode coordinator route can open the native leader question')


def lease_active(file):
    try:
        lease = read_json(Path(file))
        state = Store(lease['directory']).read()
        case = ledger.active(state)
        config = Path(lease['directory'])/'config.json'
        return bool(case and case['id'] == lease['case_id']
                    and (not config.exists() or read_json(config).get('mode') == 'active')
                    and not (Path(lease['directory'])/'jobs/draining').exists())
    except (OSError, ValueError, KeyError, TypeError):
        return False


def release_question(api, lease):
    # Only this recorded tool turn may be rejected. Other questions in the shared SID belong to the owner.
    messages = api('GET', '/session/' + lease['sid'] + '/message?limit=30')
    own = {m['info']['id'] for m in messages if m.get('info', {}).get('role') == 'assistant'
           and m['info'].get('parentID') == lease['message_id']}
    for question in api('GET', '/question'):
        if question.get('sessionID') == lease['sid'] and (question.get('tool') or {}).get('messageID') in own:
            api('POST', '/question/' + question['id'] + '/reject', {})
    return api('GET', '/session/status').get(lease['sid'], {}).get('type', 'idle') == 'idle'


class FormUnavailable(ValueError):
    """The leader could not show or finish the form (not a tampered or dismissed answer): only this may auto-rescue."""


def step(controller, api=None):
    state = controller.read()
    target = state['manifest']['target']
    directory = controller.directory
    if state.get('parent_origin'):
        directory, target = parent_directory(controller, state)
    lease_file = directory.parent/'runner/native-question.json'
    lease_file.parent.mkdir(parents=True, exist_ok=True)
    api = api or OpenCode(directory.parents[2])
    # Admission, completion and cleanup share the sprint lock across all its lanes.
    with (lease_file.parent/'native-question.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if lease_file.exists():
            lease = read_json(lease_file)
            if not lease_active(lease_file):
                if not release_question(api, lease):
                    return {'ownership': 'controller', 'status': 'quota_question_closing'}
                lease_file.unlink()
            elif lease['directory'] != str(controller.directory):
                return {'ownership': 'controller', 'status': 'quota_leader_busy'}
        config = controller.directory/'config.json'
        if ((config.exists() and read_json(config).get('mode') != 'active')
                or (controller.directory/'jobs/draining').exists()):
            return None
        try:
            return _step(controller, api, lease_file)
        except FormUnavailable:
            # The retained leader cannot show or complete the native form (non-interactive, ended, timed out):
            # apply the owner-approved ordered rescue policy instead of parking the case for a human.
            result = auto_rescue(controller)
            if result is None:
                raise
            lease_file.unlink(missing_ok=True)
            return result


def auto_rescue(controller):
    """Owner-approved fallback (policy `quota_auto_rescue`): pick the first AVAILABLE profile in the role's fixed order.

    Never invents a model: the profile must already be a proposed option under the current policy, so resolve() still
    enforces role floors, rescue-only evidence and stale-policy checks. Roles without an order (review_pinned) stay manual."""
    from .quota import _dispatch_policy
    state = controller.read()
    case = state.get('case') or {}
    cfg = _dispatch_policy(controller).get('quota_auto_rescue') or {}
    if case.get('reason') != REASON or not case.get('delivered') or not cfg.get('enabled'):
        return None
    proposal = controller.recommend_models(case['id'])
    order = cfg.get('order', {}).get(proposal['role'], [])
    pick = next((name for name in order if proposal['options'].get(name, {}).get('available')), None)
    if pick is None:
        return None
    try:
        controller.resolve_case(case['id'], 'select_model', controller.read()['revision'], {'profile': pick})
    except Conflict:
        return {'ownership': 'controller', 'status': 'quota_model_refresh', 'case_id': case['id']}
    return {'ownership': 'controller', 'status': 'quota_auto_rescued', 'case_id': case['id'], 'profile': pick}


def _step(controller, api, lease_file):
    """One nonblocking poll. No new session, chat parser, model selection by the coordinator, or automatic resubmission."""
    state = controller.read()
    case = state.get('case') or {}
    if case.get('reason') != REASON:
        return None
    target = state['manifest']['target']
    leader_directory = controller.directory
    if state.get('parent_origin'):
        leader_directory, target = parent_directory(controller, state)
    leader_root = leader_directory.parents[2]
    registry = read_json(leader_directory.parent/'runner'/'leader-native.json')
    session = registry.get('session') or {}
    sid = session.get('sid', '')
    if registry.get('target') != target or not sid.startswith('ses_') or not sid.replace('_', '').isalnum():
        raise FormUnavailable('quota question needs the retained OpenCode leader; no new session was opened')
    native = api('GET', '/session/' + sid)
    if Path(native['directory']).resolve() != leader_root.resolve() or native['id'] != sid:
        raise ValueError('OpenCode leader belongs to another worktree')
    previous = case.get('native_model_question')
    record = previous or {}
    if record.get('rejected'):
        raise Conflict('native question admission was rejected three times; correct the server configuration')
    if record and record['sid'] != sid:
        raise Conflict('leader changed while question admission or answer is pending; reconcile the recorded turn')
    if record.get('retry_at', 0) > time.time():
        return {'ownership': 'controller', 'status': 'quota_question_backoff', 'case_id': case['id']}
    if not record or record.get('refresh'):
        busy = api('GET', '/session/status').get(sid, {}).get('type', 'idle')
        starting_file = leader_directory.parent/'runner/native-question-cli.json'
        if starting_file.exists():
            from .jobs import _proc, _boot
            starting = read_json(starting_file)
            proc = _proc(starting['pid']) if starting else None
            if proc and proc['start'] == starting['start'] and starting['boot'] == _boot():
                return {'ownership': 'controller', 'status': 'quota_leader_busy', 'case_id': case['id']}
        helper = Path(__file__).resolve().parents[2]/'cook2-lib.sh'
        cli_live = subprocess.run(['bash', '-c', '. "$1"; cook2_oc_live "$2" "$3"', 'quota-ui',
                                   str(helper), str(leader_root), target], capture_output=True, text=True, timeout=10)
        if busy != 'idle' or cli_live.stdout.strip():
            return {'ownership': 'controller', 'status': 'quota_leader_busy', 'case_id': case['id']}
        proposal = controller.recommend_models(case['id'])
        form = model_question(proposal)
        serial = record.get('serial', 0) + 1
        identity = hashlib.sha256(f"{case['id']}:{serial}".encode()).hexdigest()[:30]
        record = {'sid': sid, 'serial': serial, 'message_id': 'msg_' + identity,
                  'form': form, 'created_at': time.time(), 'permission': native.get('permission', [])}
        # Persist before admission: a transport failure must not create another paid turn on every runner tick.
        from .quota import _dispatch_policy
        model = question_model(session, state, controller.clock(), _dispatch_policy(controller))
        tool_ids = api('GET', '/experimental/tool/ids')
        if 'question' not in tool_ids:
            raise ValueError('the local OpenCode server does not expose the native question tool')
        save_question(controller, case['id'], record, previous)
        write_json(lease_file, {**record, 'directory': str(controller.directory), 'case_id': case['id']})
        try:
            api('POST', '/session/' + sid + '/prompt_async', {
                'messageID': record['message_id'],
                'agent': 'plan',
                'model': model,
                'system': 'Quota recovery UI only. Call question exactly once with the supplied JSON. '
                      'Do not run other tools, select an option, or print the options as chat. '
                      'After the user answers, stop. Jev applies the native answer itself.',
                'parts': [{'type': 'text', 'text': 'Open this native question form:\n' + json.dumps(form, ensure_ascii=False)}]})
        except HTTPError as exc:
            if exc.code in (400, 401, 403, 404, 405, 409, 422):
                lease_file.unlink()
                save_question(controller, case['id'], {**record, 'refresh': serial < 3, 'rejected': serial >= 3,
                              'retry_at': time.time() + 30 * serial}, record)
            raise
    if record['sid'] != sid:
        raise Conflict('leader changed while the native quota form was pending')
    pending = False
    messages = api('GET', '/session/' + sid + '/message?limit=30')
    for message in messages:
        info = message.get('info', {})
        if info.get('role') != 'assistant' or info.get('parentID') != record['message_id']:
            continue
        for part in message.get('parts', []):
            if part.get('type') != 'tool' or part.get('tool') != 'question':
                continue
            tool = part.get('state', {})
            if tool.get('input') != record['form']:
                raise ValueError('leader question does not match the exact quota form')
            if tool.get('status') == 'error':
                if release_question(api, read_json(lease_file)):
                    lease_file.unlink()
                raise ValueError('native quota question failed or was dismissed; case preserved')
            if tool.get('status') != 'completed':
                pending = True
                continue
            result = tool.get('metadata') or {}
            answers = result.get('answers') if isinstance(result, dict) else None
            if (not isinstance(answers, list) or len(answers) != 1 or not isinstance(answers[0], list)
                    or len(answers[0]) != 1 or not isinstance(answers[0][0], str)):
                raise ValueError('native quota answer must contain exactly one model option')
            profile = answers[0][0]
            if profile not in {o['label'] for o in record['form']['questions'][0]['options']}:
                raise ValueError('native quota answer is not one of the offered model options')
            if api('GET', '/session/status').get(sid, {}).get('type', 'idle') != 'idle':
                return {'ownership': 'controller', 'status': 'quota_model_choice', 'case_id': case['id']}
            current = controller.read()
            try:
                controller.resolve_case(case['id'], 'wait_quota' if profile == 'WAIT' else 'select_model',
                                        current['revision'], None if profile == 'WAIT' else {'profile': profile})
            except Conflict:
                refreshed = controller.recommend_models(case['id'])
                if model_question(refreshed) == record['form']:
                    raise
                save_question(controller, case['id'], {**record, 'refresh': True}, record)
                lease_file.unlink(missing_ok=True)
                return {'ownership': 'controller', 'status': 'quota_model_refresh', 'case_id': case['id']}
            lease_file.unlink(missing_ok=True)
            return {'ownership': 'controller', 'status': 'quota_model_selected', 'case_id': case['id']}
        if pending:
            continue
        if info.get('time', {}).get('completed'):
            raise FormUnavailable('leader ended without a completed native model question; case preserved')
    if not pending and time.time() - record['created_at'] > 120:
        raise FormUnavailable('leader did not open the native model question within 120 seconds; case preserved')
    return {'ownership': 'controller', 'status': 'quota_model_choice', 'case_id': case['id']}
