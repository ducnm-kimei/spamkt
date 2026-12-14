"""Ask through the retained OpenCode leader; only native tool answers authorize a quota recovery."""
import base64
import json
import os
from pathlib import Path
import time
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen
import uuid

from .artifacts import read_json, write_json
from .quota import REASON, model_question, provider_hold
from .availability import unavailable_facts
from .state import Conflict


class OpenCode:
    def __init__(self, root):
        self.root = str(root)
        self.url = os.environ.get('COOK2_OC_SERVER_URL', 'http://127.0.0.1:4096').rstrip('/')
        parsed = urlparse(self.url)
        if parsed.scheme != 'http' or parsed.hostname not in ('127.0.0.1', 'localhost', '::1'):
            raise ValueError('model question requires a local OpenCode server')

    def __call__(self, method, path, body=None):
        separator = '&' if '?' in path else '?'
        headers = {'Content-Type': 'application/json'}
        if os.environ.get('OPENCODE_SERVER_PASSWORD'):
            pair = os.environ.get('OPENCODE_SERVER_USERNAME', 'opencode') + ':' + os.environ['OPENCODE_SERVER_PASSWORD']
            headers['Authorization'] = 'Basic ' + base64.b64encode(pair.encode()).decode()
        request = Request(self.url + path + separator + urlencode({'directory': self.root}),
                          data=None if body is None else json.dumps(body).encode(), method=method,
                          headers=headers)
        with urlopen(request, timeout=5) as response:
            raw = response.read(4_000_001)
        if len(raw) > 4_000_000:
            raise ValueError('oversized OpenCode question response')
        return json.loads(raw) if raw else None


def step(controller, api=None):
    """One nonblocking poll. No new session, chat parser, model selection by the coordinator, or automatic resubmission."""
    state = controller.read()
    case = state.get('case') or {}
    if case.get('reason') != REASON:
        return None
    target = state['manifest']['target']
    leader_directory = controller.directory
    origin = state.get('parent_origin')
    if origin:
        leader_directory = Path(origin['parent_directory']).resolve()
        target = origin['parent_target']
        if leader_directory != leader_directory.parents[2]/'.cook2'/target/'jev':
            raise ValueError('invalid commissioned parent leader directory')
    leader_root = leader_directory.parents[2]
    api = api or OpenCode(leader_root)
    registry = read_json(leader_directory.parent/'runner'/'leader-native.json')
    session = registry.get('session') or {}
    sid = session.get('sid', '')
    if registry.get('target') != target or not sid.startswith('ses_') or not sid.replace('_', '').isalnum():
        raise ValueError('quota question needs the retained OpenCode leader; no new session was opened')
    native = api('GET', '/session/' + sid)
    if Path(native['directory']).resolve() != leader_root.resolve() or native['id'] != sid:
        raise ValueError('OpenCode leader belongs to another worktree')
    marker = controller.directory/'model-question.json'
    record = read_json(marker) if marker.exists() else {}
    if record.get('case_id') != case['id']:
        busy = api('GET', '/session/status').get(sid, {}).get('type', 'idle')
        if busy != 'idle':
            return {'ownership': 'controller', 'status': 'quota_leader_busy', 'case_id': case['id']}
        proposal = controller.recommend_models(case['id'])
        form = model_question(proposal)
        record = {'case_id': case['id'], 'sid': sid, 'message_id': 'msg_' + uuid.uuid4().hex,
                  'form': form, 'created_at': time.time()}
        # Persist before admission: a transport failure must not create another paid turn on every runner tick.
        compat = session['compat']
        gone = unavailable_facts(state, controller.clock())
        if ((compat['provider'], compat['model']) in gone
                or provider_hold(compat['provider'], controller.clock())):
            routes = [r for r in proposal['options'].values() if r['available'] and r['backend'] == 'opencode']
            if not routes:
                raise ValueError('no available OpenCode model can open the native leader question')
            compat = routes[0]
        write_json(marker, record)
        api('POST', '/session/' + sid + '/prompt_async', {
            'messageID': record['message_id'],
            'model': {'providerID': compat['provider'], 'modelID': compat['model']},
            'system': 'Quota recovery UI only. Call question exactly once with the supplied JSON. '
                      'Do not run other tools, select an option, or print the options as chat. '
                      'After the user answers, stop. Jev applies the native answer itself.',
            'parts': [{'type': 'text', 'text': 'Open this native question form:\n' + json.dumps(form, ensure_ascii=False)}]})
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
            current = controller.read()
            controller.resolve_case(record['case_id'], 'select_model', current['revision'], {'profile': profile})
            return {'ownership': 'controller', 'status': 'quota_model_selected', 'case_id': record['case_id']}
        if pending:
            continue
        if info.get('time', {}).get('completed'):
            raise ValueError('leader ended without a completed native model question; case preserved')
    if not pending and time.time() - record['created_at'] > 120:
        raise ValueError('leader did not open the native model question within 120 seconds; case preserved')
    return {'ownership': 'controller', 'status': 'quota_model_choice', 'case_id': case['id']}
