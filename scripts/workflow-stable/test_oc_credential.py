import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HELPER = Path(__file__).with_name('oc-credential.py')


class OpenCodeCredential(unittest.TestCase):
    def key(self, provider, auth):
        run = subprocess.run([sys.executable, '-I', str(HELPER), 'key', provider, str(auth)],
                             capture_output=True, text=True, timeout=10)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stderr, '')
        return run.stdout.strip()

    def make_db(self, directory, rows):
        db = Path(directory) / 'opencode.db'
        conn = sqlite3.connect(db)
        try:
            conn.execute('create table credential (id text, integration_id text, label text, value text, '
                         'connector_id text, method_id text, active integer, time_created integer, time_updated integer)')
            for i, (integration, value, active) in enumerate(rows):
                conn.execute('insert into credential values (?, ?, ?, ?, null, null, ?, ?, ?)',
                             (f'cred_{i}', integration, 'label', json.dumps(value), active, i, i))
            conn.commit()
        finally:
            conn.close()
        return db

    def test_legacy_auth_json_api_and_key_types(self):
        with tempfile.TemporaryDirectory() as tmp:
            auth = Path(tmp) / 'auth.json'
            auth.write_text(json.dumps({
                'opencode-go': {'type': 'api', 'key': 'legacy-go'},
                'xingchi': {'type': 'key', 'key': 'legacy-x'},
            }))
            self.assertEqual(self.key('opencode-go', auth), 'legacy-go')
            self.assertEqual(self.key('xingchi', auth), 'legacy-x')
            self.assertEqual(self.key('missing', auth), '')

    def test_v2_credential_store_maps_opencode_to_opencode_go(self):
        with tempfile.TemporaryDirectory() as tmp:
            auth = Path(tmp) / 'auth.json'
            auth.write_text(json.dumps({'xingchi': {'type': 'api', 'key': 'legacy-x'}}))
            self.make_db(tmp, [
                ('opencode', {'type': 'key', 'key': 'v2-go'}, 1),
                ('opencode', {'type': 'key', 'key': 'inactive-go'}, 0),
            ])
            self.assertEqual(self.key('opencode-go', auth), 'v2-go')
            self.assertEqual(self.key('opencode', auth), 'v2-go')

    def test_exact_integration_wins_and_missing_db_is_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            auth = Path(tmp) / 'auth.json'
            auth.write_text('{}')
            self.make_db(tmp, [
                ('opencode', {'type': 'key', 'key': 'alias-key'}, 1),
                ('opencode-go', {'type': 'key', 'key': 'exact-key'}, 1),
            ])
            self.assertEqual(self.key('opencode-go', auth), 'exact-key')


if __name__ == '__main__':
    unittest.main()
