#!/usr/bin/env python3
"""Bounded live diagnostics: metadata only, never authentication contents."""
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile

import sys
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.client import Client

home = Path.home()
key = home/'.config/spamkt/jev.env'
info = key.stat()
report = {'key_source': {'exists': True, 'mode': oct(stat.S_IMODE(info.st_mode)), 'regular': stat.S_ISREG(info.st_mode)}}
os.environ['TYPESAFE_API_KEY_FILE'] = str(key)
try:
    choice = Client().choose({'purpose': 'runtime diagnostic'}, {'A': 'Proceed with bounded canary', 'B': 'Defer'},
                             'Choose A for the explicitly requested bounded diagnostic.')
    report['jev'] = {k: choice.get(k) for k in ('source', 'choice', 'model', 'usage')}
except ValueError as exc:
    report['jev'] = {'error_class': type(exc).__name__}
config = home/'.config/opencode/opencode.json'
try:
    value = json.loads(config.read_text())
    report['opencode_config'] = {'providers': list(value.get('provider', {})), 'plugin_count': len(value.get('plugin', []))}
except (OSError, ValueError):
    report['opencode_config'] = {'json': False}
directory = Path(tempfile.mkdtemp(prefix='jev-diagnostic-', dir='/tmp/opencode'))
report['evidence'] = str(directory)
cmd = ['timeout', '20', 'strace', '-f', '-e', 'trace=connect,flock', '-o', str(directory/'connect.trace'),
       'opencode', 'run', '--pure', '--format', 'json', '--auto', '-m', 'opencode-go/deepseek-v4.1-flash',
       '--dir', str(directory), 'Reply OK only. No tools, files, network tools or subagents.']
with (directory/'stdout.jsonl').open('w') as out, (directory/'stderr.log').open('w') as err:
    run = subprocess.run(cmd, stdout=out, stderr=err)
report['opencode'] = {'exit_code': run.returncode, 'stdout_bytes': (directory/'stdout.jsonl').stat().st_size,
                      'stderr_bytes': (directory/'stderr.log').stat().st_size}
(directory/'report.json').write_text(json.dumps(report, indent=2))
print(json.dumps(report))
