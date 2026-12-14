"""Coordinator-only owner selection at the real OpenCode backend boundary."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from jev.coordinator import available_native_route, native_route

REPO = Path(__file__).resolve().parents[2]


class CoordinatorRoute(unittest.TestCase):
    def backend(self, root, **overrides):
        binary = root / 'opencode'
        binary.write_text('''#!/usr/bin/env python3
import json,os,sys
json.dump({'argv':sys.argv[1:], 'config':json.loads(os.environ['OPENCODE_CONFIG_CONTENT']),
           'writer_model':os.environ.get('COOK2_OC_MODEL'),
           'writer_provider':os.environ.get('COOK2_OC_PROVIDER')}, open('observed.json','w'))
print('{"type":"text","sessionID":"ses_coordinator123","part":{"text":"ok"}}')
''')
        binary.chmod(0o700)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('COOK2_', 'WFC_'))}
        env.update(overrides)
        script = '''set -e
source "$1/scripts/workflow-stable/oc-backend.sh"
SRC="$1"; TARGET=S11-01; DIR="$PWD/runner"
COOK2_OC_BIN="$PWD/opencode"; COOK2_OC_ENV=/dev/null
log() { :; }
oc_start packet ses_coordinator123 || exit $?
wait "$(<"$DIR/oc/$SHORT.pid")"
'''
        run = subprocess.run(['bash', '-c', script, 'fixture', str(REPO)], cwd=root,
                             env=env, capture_output=True, text=True, timeout=10)
        return run, json.loads((root / 'observed.json').read_text()) if (root / 'observed.json').exists() else None

    def test_owner_sol_selection_is_only_for_coordinator_and_keeps_explicit_sid(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run, observed = self.backend(root, COOK2_OC_ORCH_MODEL='gpt-6.1-sol', COOK2_OC_ORCH_PROVIDER='openai')
            self.assertEqual(run.returncode, 0, run.stderr)
            argv = observed['argv']
            self.assertEqual(argv[argv.index('-m') + 1], 'openai/gpt-6.1-sol')
            self.assertEqual(argv[argv.index('--session') + 1], 'ses_coordinator123')
            self.assertIsNone(observed['writer_model'])
            self.assertIsNone(observed['writer_provider'])
            agents = observed['config']['agent']
            self.assertEqual(agents['ws-reviewer']['model'], 'opencode-go/glm-5.3')
            self.assertEqual(agents['ws-planner']['model'], 'opencode-go/glm-5.3')
            self.assertNotIn('xingchi', argv[argv.index('-m') + 1])

    def test_partial_coordinator_pin_is_refused_before_any_cli_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            run, observed = self.backend(Path(tmp), COOK2_OC_ORCH_MODEL='gpt-6.1-sol')
            self.assertEqual(run.returncode, 2, run.stderr)
            self.assertIsNone(observed)

    def test_native_wake_reads_same_target_local_pin(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            marker = root / '.cook2/S11-01/oc-orchestrator-model'
            marker.parent.mkdir(parents=True)
            marker.write_text('gpt-6.1-sol\nopenai\n')
            with patch.dict(os.environ, {}, clear=True):
                self.assertEqual(native_route(root, {}, target='S11-01'), ('openai', 'gpt-6.1-sol'))

    def test_native_wake_uses_xingchi_after_the_other_opencode_routes(self):
        primary = ('opencode-go', 'deepseek-v4.1-flash')
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'COOK2_OC_HOLD_DIR': tmp}):
            self.assertEqual(available_native_route(REPO, primary, {}, 100), (primary, 0))
            (Path(tmp)/'opencode-go').write_text('300')
            self.assertEqual(available_native_route(REPO, primary, {}, 100), (('openai', 'gpt-6.1-sol'), 0))
            (Path(tmp)/'openai').write_text('400')
            self.assertEqual(available_native_route(REPO, primary, {}, 100), (primary, 300))
            (Path(tmp)/'opencode-go.quota').write_text('300')
            (Path(tmp)/'openai.quota').write_text('400')
            self.assertEqual(available_native_route(REPO, primary, {}, 100), (('xingchi', 'gpt-6.1-sol'), 0))
            (Path(tmp)/'xingchi').write_text('200')
            self.assertEqual(available_native_route(REPO, primary, {}, 100), (primary, 200))


if __name__ == '__main__':
    unittest.main()
