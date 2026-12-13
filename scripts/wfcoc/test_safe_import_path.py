"""Direct router entrypoint must work in the safe-path environment inherited from real gates."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class SafeRouterEntrypoint(unittest.TestCase):
    def test_resolve_with_safe_path_does_not_depend_on_the_working_directory(self):
        router = Path(__file__).resolve().parent / 'router.py'
        with tempfile.TemporaryDirectory() as tmp:
            sentinel = Path(tmp) / 'unexpected-import'
            (Path(tmp) / 'json.py').write_text('from pathlib import Path\nPath(%r).touch()\n' % str(sentinel))
            env = {k: v for k, v in os.environ.items() if not k.startswith(('PYTHON', 'WFC_', 'COOK2_'))}
            result = subprocess.run([sys.executable, str(router), 'resolve', '--role', 'code', '--complexity', 'low',
                                     '--area', 'logic'], cwd=tmp, env={**env, 'PYTHONSAFEPATH': '1'},
                                    capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(result.stdout)['model'])
            self.assertFalse(sentinel.exists())
