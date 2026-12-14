#!/usr/bin/env python3
"""Run a workflow Codex worker with explicit filesystem permissions."""
import json
import os
from pathlib import Path
import sys


def filesystem(root, writable):
    # Narrow writes to existing entries. A writable project root could let the
    # worker replace workflow helpers or introduce a higher-priority Makefile.
    rules = {':root': 'read'}
    codex_home = Path(os.environ.get('CODEX_HOME', Path.home()/'.codex'))
    for path in (Path.home()/'.ssh', Path.home()/'.config', Path.home()/'.local/share/opencode',
                 codex_home/'auth.json', codex_home/'config.toml', codex_home/'sessions',
                 codex_home/'archived_sessions', Path('/var/run/docker.sock')):
        if path.exists():
            rules[str(path.resolve())] = 'deny'
    for path in root.iterdir():
        name = path.name.lower()
        if path.is_symlink() or name.startswith('.') or name in {'scripts', 'makefile', 'gnumakefile'}:
            continue
        if name.startswith(('compose', 'docker-compose')):
            continue
        if writable:
            rules[str(path.resolve())] = 'write'
    for name in ('.env', '.env.*'):
        rules[str(root/name)] = 'deny'
    artifacts = root/'.wfcoc'
    if writable and artifacts.is_dir() and not artifacts.is_symlink():
        rules[str(artifacts)] = 'write'
    return 'permissions.workflow.filesystem={' + ','.join(
        json.dumps(key, ensure_ascii=False) + '=' + json.dumps(value) for key, value in rules.items()) + '}'


def main():
    model, mode = sys.argv[1:]
    if mode not in ('read-only', 'workspace-write'):
        raise ValueError('invalid Codex worker role permissions')
    bin_path = os.environ.get('WFC_CODEX_BIN') or 'codex'
    for key in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK'):
        os.environ.pop(key, None)
    args = [bin_path, 'exec', '--json', '--model', model, '--ignore-user-config', '--ephemeral',
            '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
            '-c', 'mcp_servers={}', '-c', 'default_permissions="workflow"',
            '-c', 'permissions.workflow.network.enabled=false',
            '-c', filesystem(Path.cwd().resolve(), mode == 'workspace-write'), '-']
    os.execvp(bin_path, args)


if __name__ == '__main__':
    main()
