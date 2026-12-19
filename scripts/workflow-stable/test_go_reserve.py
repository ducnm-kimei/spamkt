"""Go worker admission must leave the leader's weekly allowance untouched."""
import concurrent.futures
import tempfile
import unittest
from pathlib import Path
from go_reserve import Budget, Reserved, request_bound


class Reserve(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.file = Path(self.tmp.name)/'budget.json'
        self.meter = {'percent': 87, 'resetsAt': '2026-12-21T00:00:00Z', 'status': 'ok'}

    def test_worker_cannot_spend_the_last_ten_percent(self):
        with self.assertRaises(Reserved): Budget(self.file).reserve(self.meter, 3)

    def test_account_reservations_are_atomic_across_parallel_jobs(self):
        def enter(_):
            try: return Budget(self.file).reserve(self.meter, 1.5)
            except Reserved: return None
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            ids = list(pool.map(enter, range(3)))
        self.assertEqual(sum(i is not None for i in ids), 1)

    def test_finished_request_releases_unused_budget_but_keeps_actual_cost(self):
        budget = Budget(self.file)
        key = budget.reserve(self.meter, 1.5)
        budget.finish(key, .1)
        self.assertIsInstance(budget.reserve(self.meter, 1.5), str)

    def test_missing_usage_keeps_the_whole_bound_reserved(self):
        budget = Budget(self.file)
        key = budget.reserve(self.meter, 1.5)
        budget.finish(key, None)
        with self.assertRaises(Reserved): budget.reserve(self.meter, 1.5)

    def test_week_reset_does_not_reuse_the_old_week_reservations(self):
        budget = Budget(self.file)
        budget.reserve(self.meter, 1.5)
        self.meter.update(percent=0, resetsAt='2026-12-28T00:00:00Z')
        self.assertIsInstance(budget.reserve(self.meter, 1.5), str)

    def test_request_bound_uses_context_output_peak_price_and_smallest_plan(self):
        model = {'limit': {'context': 1000000, 'output': 100000}, 'cost': {
            'text': {'input': {'price': 1}, 'output': {'price': 2}},
            'multipliers': [{'factor': 2}]}, 'go': {'monthly_usage': {'go': 100, 'go-plus': 200}}}
        self.assertAlmostEqual(request_bound(model), 4.8)

    def test_a_lagging_meter_cannot_undo_a_higher_usage_already_observed(self):
        budget = Budget(self.file)
        with self.assertRaises(Reserved): budget.reserve({**self.meter, 'percent': 95}, 1)
        with self.assertRaises(Reserved): budget.reserve(self.meter, 1)

    def test_equivalent_iso_reset_formats_preserve_charges(self):
        budget = Budget(self.file)
        meter = {**self.meter, 'percent': 85}
        key = budget.reserve(meter, 4)
        budget.finish(key, 4)
        with self.assertRaises(Reserved):
            budget.reserve({**meter, 'resetsAt': '2026-12-21T00:00:00.000Z'}, 4)

    def test_orphaned_requests_are_not_carried_through_every_future_week(self):
        budget = Budget(self.file)
        budget.reserve({**self.meter, 'percent': 0}, 89)
        with self.assertRaises(Reserved):
            budget.reserve({**self.meter, 'percent': 0, 'resetsAt': '2026-12-28T00:00:00Z'}, 1)
        self.assertIsInstance(budget.reserve({**self.meter, 'percent': 0,
                             'resetsAt': '2027-01-04T00:00:00Z'}, 1), str)

    def test_unrecognised_tier_pricing_is_not_treated_as_the_base_price(self):
        model = {'limit': {'context': 1000000, 'output': 100000}, 'cost': {'text': {
            'input': {'price': .1, 'context_tiers': [{'over': 272000, 'price': .2}]},
            'output': {'price': .6}}}, 'go': {'monthly_usage': {'go': 100}}}
        with self.assertRaises(ValueError): request_bound(model)

    def test_meter_increase_does_not_remove_unconfirmed_worker_cost(self):
        budget = Budget(self.file)
        key = budget.reserve({**self.meter, 'percent': 80}, 4)
        budget.finish(key, 4)
        with self.assertRaises(Reserved):
            budget.reserve({**self.meter, 'percent': 85}, 3)

    def test_charge_finishing_after_reset_survives_first_new_meter(self):
        from datetime import datetime, timezone
        boundary = datetime(2026, 12, 21, tzinfo=timezone.utc).timestamp()
        now = [boundary - 10]
        budget = Budget(self.file, clock=lambda: now[0])
        key = budget.reserve({**self.meter, 'percent': 85}, 4)
        now[0] = boundary + 1
        budget.finish(key, 4)
        with self.assertRaises(Reserved):
            budget.reserve({**self.meter, 'percent': 85, 'resetsAt': '2026-12-28T00:00:00Z'}, 1)

    def test_crossing_request_can_release_unused_allowance_after_new_meter(self):
        budget = Budget(self.file)
        key = budget.reserve({**self.meter, 'percent': 85}, 4)
        new_week = {**self.meter, 'percent': 85, 'resetsAt': '2026-12-28T00:00:00Z'}
        with self.assertRaises(Reserved):
            budget.reserve(new_week, 1)
        budget.finish(key, .2)
        self.assertIsInstance(budget.reserve(new_week, 1), str)

    def test_invalid_or_unavailable_meter_never_admits_worker(self):
        for value in [None, {}, {'percent': float('nan')}, {**self.meter, 'percent': -1}]:
            with self.assertRaises(ValueError): Budget(self.file).reserve(value, 1)

    def test_five_hour_window_keeps_ten_percent_for_the_leader(self):
        rolling = lambda percent, status='ok': {'status': status, 'percent': percent, 'resetsAt': '2026-12-18T05:00:00Z'}
        budget = Budget(self.file)
        self.assertIsInstance(budget.reserve(self.meter, 1, rolling(88)), str)      # 88 + 1 margin = 89 <= 90
        with self.assertRaises(Reserved): budget.reserve(self.meter, 1, rolling(90))
        with self.assertRaises(Reserved): budget.reserve(self.meter, 1, rolling(50, 'rate-limited'))
        for bad in [{}, {'status': 'ok'}, {'status': 'ok', 'percent': float('nan')}]:
            with self.assertRaises(ValueError): budget.reserve(self.meter, 1, bad)

    def test_reserve_share_can_be_raised_but_never_below_ten_percent(self):
        from go_reserve import worker_cap
        import os
        from unittest.mock import patch
        for raw, cap in [(None, 90), ('25', 75), ('3', 90), ('x', 90), ('nan', 90), ('inf', 90)]:
            env = {} if raw is None else {'WFC_GO_RESERVE_PCT': raw}
            with patch.dict(os.environ, env, clear=False):
                if raw is None: os.environ.pop('WFC_GO_RESERVE_PCT', None)
                self.assertEqual(worker_cap(), cap)

class ProxyBoundary(unittest.TestCase):
    def test_reserved_worker_is_rejected_before_any_model_request(self):
        import importlib.util
        import json
        import threading
        from types import SimpleNamespace
        from urllib.request import Request, urlopen
        from urllib.error import HTTPError
        from unittest.mock import patch
        path = Path(__file__).with_name('go-reserve-proxy.py')
        spec = importlib.util.spec_from_file_location('go_reserve_proxy', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        model = {'limit': {'context': 1000000, 'output': 100000},
                 'cost': {'text': {'input': {'price': 1}, 'output': {'price': 2}}},
                 'go': {'monthly_usage': {'go': 100}}}
        with tempfile.TemporaryDirectory() as directory:
            upstream = SimpleNamespace(key='not-a-real-key', budget=Budget(Path(directory)/'quota.json'),
                model=lambda name: model, get=lambda path: {'usage': {'rolling': {'status': 'ok', 'percent': 5, 'resetsAt': '2026-12-21T00:00:00Z'}, 'weekly': {
                    'status': 'ok', 'percent': 89, 'resetsAt': '2026-12-21T00:00:00Z'}}})
            server = module.Proxy(upstream)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch.object(module, 'urlopen') as inference:
                    request = Request('http://127.0.0.1:%s/%s/chat/completions' % (server.server_port, server.secret),
                        data=json.dumps({'model': 'glm-5.3', 'messages': []}).encode())
                    with self.assertRaises(HTTPError) as caught:
                        urlopen(request, timeout=2)
                    self.assertEqual(caught.exception.code, 429)
                    self.assertIn(b'WFC_LEADER_RESERVE', caught.exception.read())
                    inference.assert_not_called()
                    upstream.get = lambda path: (_ for _ in ()).throw(TimeoutError())
                    with self.assertRaises(HTTPError) as telemetry:
                        urlopen(request, timeout=2)
                    self.assertEqual(telemetry.exception.code, 503)
                    message = json.loads(telemetry.exception.read())['error']['message']
                    import sys
                    sys.path.insert(0, str(Path(__file__).parents[1]/'wfcoc'))
                    from jev.availability import classify_message
                    self.assertEqual(classify_message(503, message), ('transient', 'server_error'))
                    inference.assert_not_called()
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

class WrapperBoundary(unittest.TestCase):
    def test_reserve_denial_is_typed_and_does_not_hold_the_leaders_provider(self):
        import json
        import os
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root/'opencode'
            binary.write_text('#!/usr/bin/env bash\n'
                'if [ "$1" = --version ]; then echo 1.19.6; exit 0; fi\n'
                'python3 -c \'import json,os; json.loads(os.environ["OPENCODE_CONFIG_CONTENT"]); assert "fixture-only" not in os.environ.values()\' || exit 99\n'
                'echo \'{"type":"error","error":{"message":"WFC_LEADER_RESERVE: leader budget","status":429}}\'\n'
                'exit 1\n')
            binary.chmod(0o700)
            env = {**os.environ, 'PATH': str(root) + ':' + os.environ['PATH'],
                'COOK2_OC_PROVIDER': 'opencode-go', 'COOK2_OC_MODEL': 'glm-5.3',
                'COOK2_OC_KEY_ENV': 'WFC_TEST_KEY', 'WFC_TEST_KEY': 'fixture-only',
                'COOK2_OC_NOSANDBOX': '1', 'COOK2_OC_HOLD_PINNED': '1',
                'COOK2_OC_HOLD_DIR': str(root/'holds'), 'COOK2_OC_FAILURE_FILE': str(root/'failure')}
            (root/'failure').touch()  # dispatch.sh creates the trusted receipt before calling the wrapper
            wrapper = Path(__file__).with_name('opencode.sh')
            result = subprocess.run(['bash', str(wrapper), 'exec', '--sandbox', 'workspace-write', 'synthetic'],
                env=env, cwd=root, capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertNotIn('AssertionError', result.stdout + result.stderr, 'worker inherited the real Go key')
            failure = json.loads((root/'failure').read_text())
            self.assertEqual(failure['kind'], 'reserve')
            self.assertFalse((root/'holds/opencode-go').exists(), 'the leader must still be able to use Go')

    def test_admitted_stream_forwards_usage_and_keeps_only_actual_cost(self):
        import importlib.util
        import io
        import json
        import threading
        from types import SimpleNamespace
        from urllib.request import Request, urlopen
        from unittest.mock import patch
        spec = importlib.util.spec_from_file_location('go_proxy_fixture', Path(__file__).with_name('go-reserve-proxy.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        model = {'limit': {'context': 1000000, 'output': 100000},
                 'cost': {'text': {'input': {'price': 1}, 'output': {'price': 2}}},
                 'go': {'monthly_usage': {'go': 100}}}
        class Response(io.BytesIO):
            status = 200
            headers = {'Content-Type': 'text/event-stream'}
        with tempfile.TemporaryDirectory() as directory:
            ledger = Path(directory)/'quota.json'
            upstream = SimpleNamespace(key='not-a-real-key', budget=Budget(ledger), model=lambda name: model,
                get=lambda path: {'usage': {'rolling': {'status': 'ok', 'percent': 5, 'resetsAt': '2026-12-21T00:00:00Z'}, 'weekly': {'status': 'ok', 'percent': 30,
                                                       'resetsAt': '2026-12-21T00:00:00Z'}}})
            server = module.Proxy(upstream)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                payload = b'data: {"usage":{"opencode":{"list_cost":0.1}}}\n\ndata: [DONE]\n\n'
                with patch.object(module, 'urlopen', return_value=Response(payload)) as inference:
                    request = Request('http://127.0.0.1:%s/%s/chat/completions' % (server.server_port, server.secret),
                        data=json.dumps({'model': 'glm-5.3', 'stream': True,
                                         'messages': [{'role': 'user', 'content': 'private fixture prompt'}]}).encode())
                    with urlopen(request, timeout=2) as response:
                        self.assertEqual(response.read(), payload)
                    forwarded = json.loads(inference.call_args.args[0].data)
                    self.assertTrue(forwarded['stream_options']['include_usage'])
                state = json.loads(ledger.read_text())
                self.assertAlmostEqual(state['spent'], .2)
                self.assertEqual(state['pending'], {})
                self.assertNotIn('private fixture prompt', ledger.read_text())
                self.assertNotIn('not-a-real-key', ledger.read_text())
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_responses_route_is_proxied_without_chat_stream_options(self):
        import importlib.util
        import io
        import json
        import threading
        from types import SimpleNamespace
        from urllib.request import Request, urlopen
        from unittest.mock import patch
        spec = importlib.util.spec_from_file_location('go_proxy_responses', Path(__file__).with_name('go-reserve-proxy.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        model = {'limit': {'context': 1000000, 'output': 100000},
                 'cost': {'text': {'input': {'price': 1}, 'output': {'price': 2}}},
                 'go': {'monthly_usage': {'go': 100}}}
        class Response(io.BytesIO):
            status = 200
            headers = {'Content-Type': 'text/event-stream'}
        with tempfile.TemporaryDirectory() as directory:
            ledger = Path(directory)/'quota.json'
            upstream = SimpleNamespace(key='not-a-real-key', budget=Budget(ledger), model=lambda name: model,
                get=lambda path: {'usage': {'rolling': {'status': 'ok', 'percent': 5, 'resetsAt': '2026-12-21T00:00:00Z'}, 'weekly': {'status': 'ok', 'percent': 30,
                                                       'resetsAt': '2026-12-21T00:00:00Z'}}})
            server = module.Proxy(upstream)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                payload = (b'event: response.completed\n'
                           b'data: {"type":"response.completed","response":{"usage":{"opencode":{"list_cost":0.1}}}}\n\n')
                with patch.object(module, 'urlopen', return_value=Response(payload)) as inference:
                    request = Request('http://127.0.0.1:%s/%s/responses' % (server.server_port, server.secret),
                        data=json.dumps({'model': 'deepseek-v4.1-flash', 'input': [], 'stream': True}).encode())
                    with urlopen(request, timeout=2) as response:
                        self.assertEqual(response.read(), payload)
                    forwarded = inference.call_args.args[0]
                    self.assertEqual(forwarded.full_url, module.API + '/openai/v1/responses')
                    body = json.loads(forwarded.data)
                    self.assertNotIn('stream_options', body)
                state = json.loads(ledger.read_text())
                self.assertAlmostEqual(state['spent'], .2)
                self.assertEqual(state['pending'], {})
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)
