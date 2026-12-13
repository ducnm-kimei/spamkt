import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from jev.coordinator import wake
from jev.sessions import SessionRegistry
from jev.state import Store
import test_jev_executor as fixtures

HERE = Path(__file__).resolve().parent


class NativeBackend(unittest.TestCase):
    def test_sweep_uses_worktree_registry_when_source_checkout_differs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            registry = SessionRegistry(root/'.cook2/DEMO-01/jev/sessions', 'DEMO-01')
            compat = dict(backend='opencode', provider='openai', model='gpt-6.1-sol', version='test', data_dir_identity='test')
            registry.bootstrap('ses_retained123', compat, [])
            binary = root/'fake-opencode'
            binary.write_text('#!/bin/sh\ntouch "'+str(root/'deleted')+'"\n')
            binary.chmod(0o700)
            script = 'source "$1"; SRC="$2"; TARGET=DEMO-01; COOK2_OC_BIN="$3"; oc_session_delete ses_retained123'
            args = ['bash', '-c', script, 'fixture', str(HERE.parent/'workflow-stable/oc-backend.sh'),
                    str(HERE.parents[1]), str(binary)]
            run = subprocess.run(args, cwd=root, text=True, capture_output=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertFalse((root/'deleted').exists(), 'a retained task session must survive sweep in its own worktree')
            registry.dispose(0, 0)
            subprocess.run(args, cwd=root, check=True, capture_output=True)
            self.assertTrue((root/'deleted').exists())

    def test_real_backend_passes_exact_sid_to_external_cli(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root/'fake-opencode'
            binary.write_text('#!/usr/bin/env python3\nimport json,os,sys\n'
                              'open(os.environ["NATIVE_TEST_ARGS"],"w").write(json.dumps(sys.argv[1:]))\n'
                              'print(json.dumps({"type":"step_start","sessionID":"ses_retained123"}))\n')
            binary.chmod(0o700)
            script = '''
set -e
source "$1"
log() { :; }
DIR="$2"; SRC="$3"; TARGET=DEMO-01
COOK2_OC_BIN="$4"; COOK2_OC_ENV=/dev/null
oc_start 'case packet' 'ses_retained123' || exit $?
wait "$(<"$DIR/oc/$SHORT.pid")"
'''
            env = {**os.environ, 'NATIVE_TEST_ARGS': str(root/'args.json')}
            run = subprocess.run(['bash', '-c', script, 'test',
                                  str(HERE.parent/'workflow-stable/oc-backend.sh'), directory,
                                  str(HERE.parents[1]), str(binary)], env=env, capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            args = json.loads((root/'args.json').read_text())
            self.assertEqual(args[args.index('--session')+1], 'ses_retained123')
            self.assertNotIn('--continue', args)
            self.assertNotIn('--last', args)

    def test_backend_refuses_invalid_explicit_sid_before_starting_any_process(self):
        with tempfile.TemporaryDirectory() as directory:
            script = '''
source "$1"
log() { :; }
DIR="$2"; SRC="$3"; TARGET=DEMO-01
COOK2_OC_BIN=/bin/true; COOK2_OC_ENV=/dev/null
oc_start 'case packet' 'ses_other --continue'
'''
            run = subprocess.run(['bash', '-c', script, 'test',
                                  str(HERE.parent/'workflow-stable/oc-backend.sh'), directory,
                                  str(HERE.parents[1])], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2, run.stderr)
            self.assertFalse((Path(directory)/'oc').exists())


class CoordinatorSeam(unittest.TestCase):
    def setUp(self):
        fixtures.ExecutorBoundary.setUp(self)

    def native_fixture(self, script):
        # A disposable fixture repo (never a commit in the project) gives the
        # production preflight a genuine isolated git worktree.
        repo = self.root/'fixture-repo'
        repo.mkdir()
        def git(*args):
            subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True)
        git('init', '-q')
        (repo/'seed').write_text('fixture')
        git('add', 'seed')
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
        worktree = self.root/'spamkt-cook2-native'
        git('worktree', 'add', '--detach', str(worktree), 'HEAD')
        for relative in ('scripts/wfcoc', 'scripts/workflow-stable'):
            shutil.copytree(HERE.parents[1]/relative, worktree/relative,
                            ignore=shutil.ignore_patterns('__pycache__'))
        from jev.controller import Controller
        directory = worktree/'.cook2/DEMO-01/jev'
        (worktree/'prompt.md').write_text((self.root/'prompt.md').read_text())
        controller = Controller(worktree, directory)
        manifest = self.controller.read()['manifest']
        controller.register(manifest)
        (directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active', 'scopes': ['phase']}))
        binary_dir = self.root/'bin'
        binary_dir.mkdir()
        binary = binary_dir/'opencode'
        binary.write_text(script)
        binary.chmod(0o700)
        return worktree, directory, controller, binary_dir

    def test_native_wake_uses_supervisor_then_resumes_same_sid_for_next_case(self):
        worktree, directory, controller, binary_dir = self.native_fixture('''#!/usr/bin/env python3
import json,sys
if '--version' in sys.argv:
 print('fixture-1'); sys.exit(0)
sid='ses_coordinator123'
if '--session' in sys.argv:
 assert sys.argv[sys.argv.index('--session')+1]==sid
print(json.dumps({'type':'step_start','sessionID':sid,'part':{'id': 'resume' if '--session' in sys.argv else 'initial'}}))
print(json.dumps({'type':'text','sessionID':sid,'part':{'text':'Diagnosed fixture gap; request bounded patch.'}}))
''')
        registry = SessionRegistry(directory/'sessions', 'DEMO-01')
        with patch.dict(os.environ, {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH'], 'COOK2_OC_ENV': '/dev/null'}):
            for attempt in range(2):
                chosen = controller.choose()
                controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'fixture semantic gap '+str(attempt)})
                controller.choose()
                result = wake(worktree, directory, wait=10)
                self.assertEqual(result['outcome'], 'succeeded', result)
                self.assertEqual(result['session_ids'], ['ses_coordinator123'])
                self.assertEqual(result['action'], 'reseed' if attempt == 0 else 'resume')
                self.assertEqual(result['usage']['calls'], attempt+1)
                again = wake(worktree, directory, wait=1)
                self.assertEqual(again['usage']['calls'], attempt+1)
                view = controller.read()
                case = view['case']
                controller.resolve_case(case['id'], 'retry', view['revision'])
                registry.park(case['id'], case['plan_revision'], case['id'])


    def test_native_wake_never_persists_or_forwards_runner_credentials_but_keeps_trusted_account_auth(self):
        # Fake credential sentinels only. The fake CLI reads the account login (auth.json under XDG_DATA_HOME) and
        # records the environment it actually received; the trusted launch (oc_start) alone resolves the key file.
        worktree, directory, controller, binary_dir = self.native_fixture('''#!/usr/bin/env python3
import json,os,sys
if sys.argv[1:2] != ['run']:
 print('fixture-1') if '--version' in sys.argv else None
 sys.exit(0)
auth = json.load(open(os.path.join(os.environ['XDG_DATA_HOME'], 'opencode', 'auth.json')))
json.dump({'env': dict(os.environ), 'accounts': sorted(auth)}, open(os.path.join(os.environ['HOME'], 'cli-seen.json'), 'w'))
sid = 'ses_coordinator123'
print(json.dumps({'type':'step_start','sessionID':sid,'part':{'id':'initial'}}))
print(json.dumps({'type':'text','sessionID':sid,'part':{'text':'ok'}}))
''')
        home = self.root/'fake-home'
        (home/'.codex-acc2').mkdir(parents=True)
        (home/'.codex-acc2/env').write_text('THIRDPARTY_API_KEY=FAKE_TRUSTED_KEYFILE_VALUE\n')
        data = home/'.local/share'
        (data/'opencode').mkdir(parents=True)
        (data/'opencode/auth.json').write_text(json.dumps({'openai': {'type': 'oauth', 'access': 'FAKE_ACCOUNT_LOGIN_VALUE'}}))
        secrets = {'GH_TOKEN': 'FAKE_SENTINEL_GH', 'GITHUB_TOKEN': 'FAKE_SENTINEL_GHB', 'OPENAI_API_KEY': 'FAKE_SENTINEL_OPENAI',
                   'ANTHROPIC_API_KEY': 'FAKE_SENTINEL_ANTHROPIC', 'THIRDPARTY_API_KEY': 'FAKE_SENTINEL_EXPORTED_KEY',
                   'AWS_SECRET_ACCESS_KEY': 'FAKE_SENTINEL_AWS', 'SPAMKT_ANY_CREDENTIAL': 'FAKE_SENTINEL_CUSTOM',
                   'HTTPS_PROXY': 'http://user:FAKE_SENTINEL_PROXY@proxy.invalid:3128',
                   'OPENCODE_CONFIG_CONTENT': '{"apiKey":"FAKE_SENTINEL_CONFIG"}'}
        environment = {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH'], 'HOME': str(home), 'XDG_DATA_HOME': str(data),
                       'XDG_CONFIG_HOME': str(home/'.config'), 'LANG': 'C.UTF-8', **secrets}
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'fixture semantic gap'})
        controller.choose()
        with patch.dict(os.environ, environment):
            result = wake(worktree, directory, wait=10)
        self.assertEqual(result['outcome'], 'succeeded', result)
        durable = b''.join(path.read_bytes() for path in (worktree/'.cook2').rglob('*') if path.is_file())
        intent = json.loads(next((directory/'coordinator-jobs').glob('*/intent.json')).read_text())
        for name, value in secrets.items():
            self.assertFalse(value.encode() in durable, name+' reached a durable artifact')   # never print the artifacts
            self.assertNotIn(name, intent['spec']['env'], name+' persisted in the writer-readable intent')
        self.assertEqual(intent['spec']['env']['HOME'], str(home))        # safe account/config location is kept
        self.assertEqual(intent['spec']['env']['XDG_DATA_HOME'], str(data))
        seen = json.loads((home/'cli-seen.json').read_text())
        received = json.dumps(seen['env'])
        for name, value in secrets.items():
            self.assertFalse(value in received, name+' was forwarded to the native CLI')   # oc_start sets its own OPENCODE_CONFIG_CONTENT
        self.assertEqual(seen['env']['THIRDPARTY_API_KEY'], 'FAKE_TRUSTED_KEYFILE_VALUE')   # resolved only by the trusted launch
        self.assertEqual(seen['accounts'], ['openai'])                    # the existing account login still resolves

    def test_native_wake_keeps_nondefault_trusted_launch_locations_but_no_credentials(self):
        # The runner may relocate the trusted key file (COOK2_OC_ENV), the CLI executable (COOK2_OC_BIN) and the masking
        # auth file (COOK2_OC_AUTH). Those are nonsecret LOCATIONS and must survive; every credential/inline value must not.
        worktree, directory, controller, binary_dir = self.native_fixture('''#!/usr/bin/env python3
import sys
if sys.argv[1:2] == ['run']:
 open(sys.argv[0] + '.ran-wrong-binary', 'w').close()
 sys.exit(9)
print('fixture-1') if '--version' in sys.argv else None
''')
        custom = binary_dir/'custom-oc'
        custom.write_text('''#!/usr/bin/env python3
import json,os,sys
if sys.argv[1:2] != ['run']:
 sys.exit(0)
auth = json.load(open(os.path.join(os.environ['XDG_DATA_HOME'], 'opencode', 'auth.json')))
json.dump({'env': dict(os.environ), 'accounts': sorted(auth)}, open(os.path.join(os.environ['HOME'], 'cli-seen.json'), 'w'))
sid = 'ses_coordinator123'
print(json.dumps({'type':'step_start','sessionID':sid,'part':{'id':'initial'}}))
print(json.dumps({'type':'text','sessionID':sid,'part':{'text':'ok'}}))
''')
        custom.chmod(0o700)
        home = self.root/'fake-home-b'           # deliberately has NO ~/.codex-acc2/env: only COOK2_OC_ENV can find the key
        home.mkdir()
        trusted = self.root/'trusted-location'
        trusted.mkdir()
        (trusted/'launch.env').write_text('THIRDPARTY_API_KEY=FAKE_TRUSTED_NONDEFAULT_VALUE\n')
        (trusted/'auth-copy.json').write_text('{}')
        data = self.root/'xdg-data-b'
        (data/'opencode').mkdir(parents=True)
        (data/'opencode/auth.json').write_text(json.dumps({'openai': {'type': 'oauth', 'access': 'FAKE_ACCOUNT_LOGIN_VALUE'}}))
        locations = {'COOK2_OC_ENV': str(trusted/'launch.env'), 'COOK2_OC_AUTH': str(trusted/'auth-copy.json'),
                     'COOK2_OC_BIN': str(custom)}
        secrets = {'GH_TOKEN': 'FAKE_SENTINEL_GH', 'OPENAI_API_KEY': 'FAKE_SENTINEL_OPENAI',
                   'COOK2_OC_ENV_PASS': 'FAKE_SENTINEL_ENVPASS', 'COOK2_SECRET_ANY': 'FAKE_SENTINEL_COOK2',
                   'WFC_SECRET_ANY': 'FAKE_SENTINEL_WFC', 'COOK2_OC_KEY_ENV': 'FAKE_SENTINEL_KEYENV',
                   'OPENCODE_CONFIG_CONTENT': '{"apiKey":"FAKE_SENTINEL_CONFIG"}'}
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'fixture semantic gap'})
        controller.choose()
        environment = {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH'], 'HOME': str(home), 'XDG_DATA_HOME': str(data),
                       'LANG': 'C.UTF-8', **locations, **secrets}
        with patch.dict(os.environ, environment):
            result = wake(worktree, directory, wait=10)
        self.assertFalse((binary_dir/'opencode.ran-wrong-binary').exists(), 'COOK2_OC_BIN was not honoured')
        self.assertEqual(result['outcome'], 'succeeded', result)
        durable = b''.join(path.read_bytes() for path in (worktree/'.cook2').rglob('*') if path.is_file())
        intent = json.loads(next((directory/'coordinator-jobs').glob('*/intent.json')).read_text())
        persisted = intent['spec']['env']
        for name, value in locations.items():
            self.assertEqual(persisted.get(name), value, name+' location was not preserved')
        self.assertEqual(persisted['XDG_DATA_HOME'], str(data))
        for name, value in secrets.items():
            self.assertNotIn(name, persisted, name+' persisted in the writer-readable intent')
            self.assertFalse(value.encode() in durable, name+' reached a durable artifact')
        self.assertFalse(b'FAKE_TRUSTED_NONDEFAULT_VALUE' in durable)        # the key file's content is never persisted
        seen = json.loads((home/'cli-seen.json').read_text())
        received = json.dumps(seen['env'])
        for name, value in secrets.items():
            self.assertFalse(value in received, name+' was forwarded to the native CLI')
        self.assertEqual(seen['env']['THIRDPARTY_API_KEY'], 'FAKE_TRUSTED_NONDEFAULT_VALUE')   # found via COOK2_OC_ENV only
        self.assertEqual(seen['accounts'], ['openai'])                    # XDG account still resolves

    # --- native model errors/limits are reported to Jev through the existing availability protocol ---------------------
    def native_failure_wake(self, events, rc):
        """Run one real wake against a fake CLI that prints these stdout lines and exits rc; (result, events of the Store)."""
        lines = [json.dumps(e) if isinstance(e, dict) else e for e in events]
        worktree, directory, controller, binary_dir = self.native_fixture(
            '#!/usr/bin/env python3\nimport json,sys\n'
            'if sys.argv[1:2] != ["run"]:\n print("fixture-1") if "--version" in sys.argv else None\n sys.exit(0)\n'
            'for line in '+repr(lines)+': print(line)\nsys.exit('+str(rc)+')\n')
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'fixture semantic gap'})
        controller.choose()
        self.addCleanup(patch.stopall)
        patch.dict(os.environ, {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH']}).start()
        result = wake(worktree, directory, wait=10)
        return result, directory, lambda: {k: v for k, v in Store(directory).read()['events'].items() if k.startswith('model-availability:')}

    START = {'type': 'step_start', 'sessionID': 'ses_coordinator123', 'part': {'id': 'initial'}}

    def test_structured_native_usage_limit_is_reported_as_a_pending_quota_fact_without_changing_the_route(self):
        error = {'type': 'error', 'sessionID': 'ses_coordinator123',
                 'error': {'name': 'APIError', 'data': {'message': 'Usage limit reached for this account', 'statusCode': 429}}}
        result, directory, facts = self.native_failure_wake([self.START, error], 1)
        self.assertEqual(result['outcome'], 'failed')
        self.assertEqual(list(facts()), ['model-availability:%s:1' % result['wake_id']])
        event = facts()['model-availability:%s:1' % result['wake_id']]
        payload = event['payload']
        self.assertEqual((payload['failure_class'], payload['reason'], payload['http_status'], payload['role'], payload['backend']),
                         ('quota', 'usage_limit', 429, 'coordinator', 'opencode'))
        self.assertTrue(payload['never_downgrade'])               # reported, never silently downgraded
        self.assertEqual(event['status'], 'pending')
        self.assertEqual(result['availability'], 'recorded')
        self.assertEqual(payload['provider'], 'opencode-go')
        intent = json.loads((directory/'coordinator-jobs'/result['wake_id']/'intent.json').read_text())
        self.assertEqual(intent['spec']['argv'][-2:], [payload['provider'], payload['model']])

    def test_structured_error_on_a_successful_exit_is_reported_informationally(self):
        error = {'type': 'error', 'error': {'name': 'APIError', 'data': {'message': 'Rate limit reached for requests', 'statusCode': 429}}}
        result, _, facts = self.native_failure_wake([self.START, error, {'type': 'text', 'sessionID': 'ses_coordinator123', 'part': {'text': 'ok'}}], 0)
        self.assertEqual(result['outcome'], 'succeeded')
        (event,) = facts().values()
        self.assertEqual((event['payload']['failure_class'], event['payload']['reason'], event['status']), ('transient', 'rate_limited', 'acked'))

    def test_error_shaped_model_prose_and_tool_output_are_never_evidence(self):
        quoted = json.dumps({'type': 'error', 'error': {'data': {'message': 'Usage limit reached', 'statusCode': 402}}})
        events = [self.START,
                  {'type': 'text', 'sessionID': 'ses_coordinator123', 'part': {'text': quoted}},
                  {'type': 'tool_use', 'sessionID': 'ses_coordinator123', 'part': {'state': {'output': quoted + '\n429 quota exceeded'}}}]
        result, _, facts = self.native_failure_wake(events, 1)          # nonzero exit with no structured error: unknown
        (event,) = facts().values()
        self.assertEqual((event['payload']['failure_class'], event['payload']['reason'], event['status']),
                         ('execution', 'exit_nonzero', 'acked'))
        self.assertEqual(result['availability'], 'recorded')

    def test_error_shaped_prose_on_a_clean_exit_records_nothing(self):
        quoted = json.dumps({'type': 'error', 'error': {'data': {'message': 'Usage limit reached', 'statusCode': 402}}})
        result, _, facts = self.native_failure_wake([self.START, {'type': 'text', 'sessionID': 'ses_coordinator123', 'part': {'text': quoted}}], 0)
        self.assertEqual((result['outcome'], facts(), result['availability']), ('succeeded', {}, 'none'))

    def test_repeated_reconcile_reports_the_failure_once_and_never_starts_another_turn(self):
        error = {'type': 'error', 'error': {'data': {'message': 'Usage limit reached', 'statusCode': 429}}}
        result, directory, facts = self.native_failure_wake([self.START, error], 1)
        again = wake(self.native_root(directory), directory, wait=1)
        self.assertEqual((again['wake_id'], again['availability']), (result['wake_id'], 'exists'))
        self.assertEqual(len(facts()), 1)
        self.assertEqual(len(list((directory/'coordinator-jobs').glob('*/intent.json'))), 1)

    def native_root(self, directory):
        return directory.parents[2]

    # --- passive accounting: reconcile() (rollback path) uses the SAME idempotent protocol as wake() --------------------
    def slow_native_wake(self, events, rc, pause):
        """wake(wait=0) against a fake CLI that pauses, prints these events and exits rc: (root, directory, run_id, facts)."""
        lines = [json.dumps(e) for e in events]
        worktree, directory, controller, binary_dir = self.native_fixture(
            '#!/usr/bin/env python3\nimport json,sys,time\n'
            'if sys.argv[1:2] != ["run"]:\n print("fixture-1") if "--version" in sys.argv else None\n sys.exit(0)\n'
            'time.sleep('+str(pause)+')\nfor line in '+repr(lines)+': print(line)\nsys.exit('+str(rc)+')\n')
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'fixture semantic gap'})
        controller.choose()
        self.addCleanup(patch.stopall)
        patch.dict(os.environ, {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH']}).start()
        result = wake(worktree, directory, wait=0)
        facts = lambda: {k: v for k, v in Store(directory).read()['events'].items() if k.startswith('model-availability:')}
        return worktree, directory, result['wake_id'], facts, result

    def test_standalone_reconcile_reports_a_completed_native_failure_once_through_the_same_protocol(self):
        from jev.coordinator import reconcile
        from jev.jobs import Supervisor
        error = {'type': 'error', 'sessionID': 'ses_coordinator123',
                 'error': {'name': 'APIError', 'data': {'message': 'Usage limit reached for this account', 'statusCode': 429}}}
        worktree, directory, run_id, facts, first = self.slow_native_wake([self.START, error], 1, 1)
        self.assertEqual((first['status'], first['availability']), ('running', None))
        supervisor = Supervisor(worktree, directory/'coordinator-jobs')
        self.assertEqual(supervisor.wait(run_id, 30)['receipt']['outcome'], 'failed')
        self.assertEqual(facts(), {})                                # nothing observed it yet: only passive accounting remains
        registry = reconcile(worktree, directory, run_id)             # the rollback path never calls wake()
        self.assertTrue(hasattr(registry, 'retained_ids'))            # return value of reconcile is unchanged
        (key, event), = facts().items()
        payload = event['payload']
        self.assertEqual(key, 'model-availability:%s:1' % run_id)
        self.assertEqual((payload['failure_class'], payload['reason'], payload['http_status'], payload['role'],
                          payload['backend'], event['status']), ('quota', 'usage_limit', 429, 'coordinator', 'opencode', 'pending'))
        self.assertTrue(payload['never_downgrade'])
        intent = json.loads((directory/'coordinator-jobs'/run_id/'intent.json').read_text())
        self.assertEqual(intent['spec']['argv'][-2:], [payload['provider'], payload['model']])   # the persisted actual route
        reconcile(worktree, directory, run_id)                        # repeated passive pass: no duplicate fact
        again = wake(worktree, directory, wait=1)                     # a later wake keeps its availability return, no new turn
        self.assertEqual((again['wake_id'], again['availability'], len(facts())), (run_id, 'exists', 1))
        self.assertEqual(len(list((directory/'coordinator-jobs').glob('*/intent.json'))), 1)

    def test_reconcile_never_fabricates_a_failure_for_nonterminal_ambiguous_or_stopped_jobs(self):
        from jev.coordinator import reconcile
        from jev.jobs import Supervisor
        worktree, directory, run_id, facts, first = self.slow_native_wake([self.START], 1, 30)
        supervisor = Supervisor(worktree, directory/'coordinator-jobs')
        self.assertEqual(supervisor.status(run_id)['state'], 'running')
        reconcile(worktree, directory, run_id)
        self.assertEqual(facts(), {})                                 # still running: not a failure
        supervisor.stop(run_id, grace=1)
        self.assertEqual(supervisor.wait(run_id, 30)['receipt']['outcome'], 'stopped')
        reconcile(worktree, directory, run_id)
        self.assertEqual(facts(), {})                                 # a deliberate stop is not a model fact
        ambiguous = 'e'*32                                            # worker registered, then vanished without a receipt
        dead = subprocess.Popen(['true'])
        dead.wait()
        supervisor.submit(ambiguous, [sys.executable, '-c', 'pass'], worktree, timeout=30)
        (directory/'coordinator-jobs'/ambiguous/'worker.json').write_text(json.dumps(
            {'pid': dead.pid, 'start': '1', 'boot': 'x', 'sid': dead.pid, 'child': {'pid': dead.pid, 'start': '1', 'sid': dead.pid}}))
        self.assertEqual(supervisor.status(ambiguous)['state'], 'reconciliation_required')
        reconcile(worktree, directory, ambiguous)
        self.assertEqual(facts(), {})                                 # unknown outcome is surfaced by status, never as a fact

    def test_reconcile_reports_unreadable_evidence_as_unrecorded_then_records_on_a_later_pass(self):
        from jev import coordinator
        from jev.jobs import Supervisor
        error = {'type': 'error', 'error': {'data': {'message': 'Usage limit reached', 'statusCode': 429}}}
        worktree, directory, run_id, facts, _ = self.slow_native_wake([self.START, error], 1, 1)
        Supervisor(worktree, directory/'coordinator-jobs').wait(run_id, 30)
        with patch.object(coordinator, 'native_events', side_effect=OSError('unreadable log')):
            self.assertEqual(coordinator.report_completed(worktree, directory, run_id), 'unrecorded')
        self.assertEqual(facts(), {})                                 # no guess recorded from missing evidence
        self.assertEqual(coordinator.report_completed(worktree, directory, run_id), 'recorded')
        self.assertEqual(coordinator.report_completed(worktree, directory, run_id), 'exists')
        self.assertEqual(len(facts()), 1)

    # --- packet size: a durable review-findings receipt must not make the coordinator packet exceed 9 KiB -------------
    OK_CLI = ('#!/usr/bin/env python3\nimport json,sys\n'
              'if sys.argv[1:2] != ["run"]:\n print("fixture-1") if "--version" in sys.argv else None\n sys.exit(0)\n'
              'sid="ses_coordinator123"\n'
              'print(json.dumps({"type":"step_start","sessionID":sid,"part":{"id":"initial"}}))\n'
              'print(json.dumps({"type":"text","sessionID":sid,"part":{"text":"ok"}}))\n')
    HEAD, BASE = 'a1b2c3d'+'4'*33, 'b'*40

    @classmethod
    def review_markdown(cls):
        """Genuine-shaped Vietnamese reviewer markdown with findings, case > 8 KB like the S11-01 trial (PR #1864)."""
        body = ['[code-review %s]' % cls.HEAD[:7], '', '## Tóm tắt', 'Diff thêm demo.txt nhưng còn phát hiện cần xử lý.', '']
        for n in range(1, 19):
            body += ['### Phát hiện %d (%s): demo.txt dòng %d' % (n, 'nghiêm trọng' if n == 1 else 'trung bình', n * 3),
                     'Nội dung kiểm thử chưa bao phủ trường hợp biên của thao tác %d; cần thêm test đỏ trước rồi sửa. '
                     'Ảnh hưởng: hành vi lệch tiêu chí nghiệm thu "demo exists" khi tệp rỗng hoặc bị ghi đè. '
                     'Đề xuất: kiểm tra tồn tại và nội dung trước khi báo xong.' % n, '']
        body += ['---', 'Reviewer: code-reviewer', 'Reviewed-SHA: ' + cls.HEAD, 'Verdict: findings', 'Findings: 18',
                 'Files-Checked:', '- demo.txt', 'Kết luận: có phát hiện']
        return '\n'.join(body)

    def review_findings_case(self, controller, directory):
        """Drive the real controller to an S11-01-shaped review case: a trial ship, then a durable 'findings' receipt."""
        from jev.context import digest
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'success', 'head_sha': self.HEAD, 'verified_light': True})
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {
            'outcome': 'success', 'pr': 1864, 'head_sha': self.HEAD, 'risk': 'R1', 'changed_files': ['demo.txt'],
            'publication_mode': 'trial', 'branch': 'cook2/DEMO-01a', 'repository': 'fixture/trial',
            'base_branch': 'wfcoc-jev-trial-s11-01', 'trial_base_sha': self.BASE})
        run_id = 'e'*32
        with controller.store._lock():                      # two reviews are ready; start this one without a Jev choice
            state = controller.store._read()
            state['jobs']['DEMO-01a:review'].update(status='starting', run_id=run_id, attempts=1)
            controller.store._write(state)
        text = self.review_markdown()
        run = directory/'jobs'/run_id
        run.mkdir(parents=True)
        (run/'evidence-review.md').write_text(text + '\n')   # exactly what production.review writes
        evidence = {'job_id': 'DEMO-01a:review', 'run_id': run_id, 'phase': 'DEMO-01a', 'kind': 'review', 'pr': 1864,
                    'head_sha': self.HEAD, 'files': ['demo.txt'], 'markdown_sha256': digest(text.encode()),
                    'reviewer_type': 'code-reviewer', 'agent_definition_sha256': 'c'*64, 'prompt_sha256': 'd'*64,
                    'dispatch': {'role': 'review', 'risk': 'R1', 'provider': 'anthropic', 'backend': 'claude',
                                 'model': 'claude-sonnet-5-5', 'resolved_models': ['claude-sonnet-5-5-20261001'],
                                 'attempts': 1, 'run_id': 'f'*32}}
        receipt = {'outcome': 'success', 'publication_mode': 'trial', 'evidence': evidence, 'model_role': 'review',
                   'reviewed_sha': self.HEAD, 'review_markdown': text, 'files_checked': ['demo.txt'],
                   'verdict': 'findings', 'findings': ['reviewer reported findings; see review_markdown']}
        controller.complete('DEMO-01a:review', run_id, receipt)
        controller.choose()                                  # delivers the head case
        return receipt, run/'evidence-review.md'

    def test_review_findings_case_wakes_with_a_bounded_decision_projection_and_exact_provenance(self):
        from jev.context import digest
        from jev.sessions import MAX_PACKET_BYTES
        worktree, directory, controller, binary_dir = self.native_fixture(self.OK_CLI)
        receipt, evidence_file = self.review_findings_case(controller, directory)
        durable = controller.read()['case']
        self.assertGreater(len(json.dumps(durable, ensure_ascii=False).encode()), 8000)   # S11-01 scale
        with patch.dict(os.environ, {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH']}):
            result = wake(worktree, directory, wait=10)                                    # was: SessionError > 9 KiB
        self.assertEqual(result['outcome'], 'succeeded', result)
        raw = next((directory/'coordinator-jobs').glob('*/packet.txt')).read_bytes()
        self.assertLessEqual(len(raw), MAX_PACKET_BYTES)
        sent = json.loads(raw)['current_facts']['case']
        got = sent['evidence']['receipt']
        # Decision facts and exact provenance travel unchanged; only the verbose prose is projected.
        self.assertEqual((sent['id'], sent['reason'], sent['job_id'], sent['plan_revision'], sent['fingerprint']),
                         (durable['id'], durable['reason'], durable['job_id'], durable['plan_revision'], durable['fingerprint']))
        self.assertEqual(got['evidence'], receipt['evidence'])
        for key in ('verdict', 'findings', 'files_checked', 'reviewed_sha', 'publication_mode', 'outcome', 'model_role'):
            self.assertEqual(got[key], receipt[key], key)
        self.assertNotIn('review_markdown', got)
        view = got['review_markdown_projection']
        text = receipt['review_markdown']
        self.assertEqual((view['sha256'], view['bytes'], view['truncated']), (digest(text.encode()), len(text.encode()), True))
        self.assertEqual(view['reference'], {'path': str(evidence_file.relative_to(worktree)),
                                             'sha256': digest(evidence_file.read_bytes())})
        excerpt = view['excerpt']
        self.assertTrue(excerpt.startswith('[code-review a1b2c3d]\n'))
        self.assertIn('Phát hiện 1 (nghiêm trọng)', excerpt)                 # the leading (most severe) finding survives
        for line in ('Verdict: findings', 'Findings: 18', 'Kết luận: có phát hiện', 'Reviewed-SHA: ' + self.HEAD):
            self.assertIn(line, excerpt.splitlines())                          # the decision trailer survives truncation
        self.assertTrue(text.startswith(excerpt.split('\n…\n')[0]))            # the head is a verbatim prefix
        # The durable receipt and the gate evidence are untouched.
        self.assertEqual(controller.read()['case']['evidence']['receipt'], receipt)
        self.assertEqual(evidence_file.read_text(), text + '\n')

    def test_retry_does_not_recheck_a_published_head_with_confirmed_findings(self):
        from jev.state import Conflict
        _, directory, controller, _ = self.native_fixture(self.OK_CLI)
        receipt, _ = self.review_findings_case(controller, directory)
        state = controller.read()
        with self.assertRaisesRegex(Conflict, 'new reviewed head'):
            controller.resolve_case(state['case']['id'], 'retry', state['revision'])
        self.assertEqual(controller.read()['jobs']['DEMO-01a:review']['receipt'], receipt)

    def test_case_projection_keeps_other_cases_and_only_references_verified_job_evidence(self):
        from jev.coordinator import packet_case
        worktree, directory, controller, _ = self.native_fixture(self.OK_CLI)
        receipt, evidence_file = self.review_findings_case(controller, directory)
        case = controller.read()['case']
        other = {'id': '1'*32, 'reason': 'x'*12000, 'evidence': {'job_id': 'DEMO-01a:write',
                 'receipt': {'outcome': 'failed', 'reason': 'y'*500, 'review_markdown': 'not reviewer evidence'}}}
        self.assertEqual(packet_case(worktree, directory, other), other)        # not a reviewed-publication receipt
        self.assertIsNone(packet_case(worktree, directory, None))
        jobs = controller.read()['jobs']
        projected = packet_case(worktree, directory, case, jobs=jobs)
        self.assertEqual(case, controller.read()['case'])                       # never mutates its input
        self.assertIsNotNone(projected['evidence']['receipt']['review_markdown_projection']['reference'])
        for field, value in (('kind', 'security'), ('job_id', 'DEMO-01a:security'), ('run_id', '0'*32)):
            mismatched = json.loads(json.dumps(case))
            mismatched['evidence']['receipt']['evidence'][field] = value
            self.assertEqual(packet_case(worktree, directory, mismatched, jobs=jobs), mismatched)
        # A run id that is not a plain identifier never becomes a path, even if the target exists.
        escaped = json.loads(json.dumps(case))
        escaped['evidence']['receipt']['evidence']['run_id'] = '../../../../' + str(evidence_file.parent.relative_to(worktree))
        self.assertEqual(packet_case(worktree, directory, escaped, jobs=jobs), escaped)
        # A missing, altered or symlinked artifact is not referenced (the hash-checked durable state stays the source).
        evidence_file.write_text('tampered\n')
        self.assertIsNone(packet_case(worktree, directory, case, jobs=jobs)['evidence']['receipt']['review_markdown_projection']['reference'])
        evidence_file.unlink()
        target = self.root/'outside.md'
        target.write_text(receipt['review_markdown'] + '\n')
        evidence_file.symlink_to(target)
        self.assertIsNone(packet_case(worktree, directory, case, jobs=jobs)['evidence']['receipt']['review_markdown_projection']['reference'])
        # Short reviewer prose is forwarded whole, still with exact provenance.
        short = json.loads(json.dumps(case))
        short['evidence']['receipt']['review_markdown'] = '[code-review a1b2c3d]\nngắn'
        view = packet_case(worktree, directory, short, jobs=jobs)['evidence']['receipt']['review_markdown_projection']
        self.assertEqual((view['excerpt'], view['truncated']), ('[code-review a1b2c3d]\nngắn', False))

    def test_oversized_non_review_case_still_fails_closed_before_any_native_turn(self):
        worktree, directory, controller, binary_dir = self.native_fixture(self.OK_CLI)
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'gap ' + 'z'*10000})
        controller.choose()
        from jev.sessions import SessionError
        with patch.dict(os.environ, {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH']}):
            with self.assertRaisesRegex(SessionError, 'exceeds 9 KiB'):
                wake(worktree, directory, wait=1)
        self.assertEqual(list((directory/'coordinator-jobs').glob('*/intent.json')), [])

    def test_timeout_and_deliberate_stop_are_distinguished(self):
        from jev.coordinator import report_native
        directory = self.root/'report-state'
        directory.mkdir()
        (directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active', 'scopes': ['phase']}))
        route = ('opencode-go', 'deepseek-v4.1-flash')
        self.assertEqual(report_native(directory, 'a'*32, {'outcome': 'timed_out', 'exit_code': -9}, [], *route), 'recorded')
        self.assertEqual(report_native(directory, 'b'*32, {'outcome': 'stopped', 'exit_code': -15}, [], *route), 'none')
        self.assertEqual(report_native(directory, 'c'*32, {'outcome': 'cancelled', 'exit_code': None}, [], *route), 'none')
        facts = {k: v for k, v in Store(directory).read()['events'].items() if k.startswith('model-availability:')}
        self.assertEqual(list(facts), ['model-availability:%s:1' % ('a'*32)])
        payload = facts['model-availability:%s:1' % ('a'*32)]
        self.assertEqual((payload['payload']['failure_class'], payload['payload']['reconcile_required'], payload['status']),
                         ('timeout', True, 'pending'))


if __name__ == '__main__':
    unittest.main()
