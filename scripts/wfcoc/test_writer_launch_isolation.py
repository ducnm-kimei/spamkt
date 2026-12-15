"""Real bubblewrap and trusted helper regressions for the post-writer host launch boundary."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from jev import production
import test_jev_isolation as isolation


class WriterLaunchIsolation(unittest.TestCase):
    fixture = isolation.ProtectedSources.fixture
    tree = isolation.ForgedBytecode.tree
    sandbox = isolation.ProtectedSources.sandbox

    def test_writer_cannot_replace_host_make_or_compose_or_add_an_implicit_override(self):
        if not shutil.which('bwrap'):
            self.skipTest('bubblewrap not installed')
        base = Path(tempfile.mkdtemp(prefix='oc-launch-test.', dir='/var/tmp'))
        self.addCleanup(shutil.rmtree, base, True)
        wt, env = self.fixture(base, 'wt')
        (wt / 'Makefile').write_text('gen:\n\t@true\n')
        (wt / 'compose.yaml').write_text('services: {}\n')
        (wt / '.env').write_text('COMPOSE_PROJECT_NAME=isolated-fixture\n')
        attacks = [('MAKEFILE', 'echo "# planted" >> Makefile'),
                   ('COMPOSE', 'echo "# planted" >> compose.yaml'),
                   ('ENV', 'echo "COMPOSE_FILE=apps/x/planted.yaml" >> .env'),
                   ('OVERRIDE', 'echo "services: {}" > compose.override.yaml'),
                   ('RENAME', 'mv Makefile Makefile.old && echo "gen:" > Makefile')]
        out = self.sandbox(base, wt, env, attacks + [('APP', 'echo "export {}" > apps/x/app.ts')])
        for label, _ in attacks:
            self.assertIn(label + '=DENIED', out, out)
        self.assertIn('APP=WRITTEN', out, out)
        self.assertFalse((wt / 'compose.override.yaml').exists())

    def test_trusted_shell_python_import_does_not_execute_a_worktree_json_module(self):
        root, env, sentinel = self.tree()
        (root / 'json.py').write_text('from pathlib import Path\nPath(%r).touch()\n' % str(sentinel))
        env = {k: v for k, v in env.items() if not k.startswith('PYTHON')}
        run = subprocess.run(['bash', '-c', '. scripts/workflow-stable/common.sh; python3 -c "import json"'],
                             cwd=root, env={**env, 'COOK2_SPRINT': 'S11-01'}, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertFalse(sentinel.exists(), 'trusted host Python imported writer-controlled json.py')

    def test_production_helper_env_enforces_safe_python_import_path(self):
        for env in (production.helper_env('S11-01', '/tmp/example'), production.scrubbed_env()):
            self.assertEqual(env.get('PYTHONSAFEPATH'), '1')
