#!/usr/bin/env python3
"""Run a workflow Codex worker with explicit filesystem permissions."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def filesystem(root, writable):
    # Read only the runtime and the current worktree. The outer Codex process loads
    # credentials before launching tools, so the sandbox has no need for the home directory.
    binary = shutil.which(os.environ.get('WFC_CODEX_BIN') or 'codex')
    rules = {':minimal': 'read', str(root): 'read'}
    if binary:
        rules[str(Path(binary).resolve())] = 'read'
    # Linked worktrees hold refs and objects in the main checkout's git directory.
    for flag in ('--git-common-dir', '--absolute-git-dir'):
        result = subprocess.run(['git', 'rev-parse', '--path-format=absolute', flag], cwd=root,
                                capture_output=True, text=True, timeout=5, check=False)
        if result.returncode == 0:
            rules[str(Path(result.stdout.strip()).resolve())] = 'read'

    # Keep writable roots below the worktree so helpers, instructions and git state
    # cannot be replaced by renaming their ancestors.
    for path in root.iterdir():
        name = path.name.lower()
        if path.is_symlink() or name.startswith('.') or name in {'scripts', 'docs', 'agents.md', 'claude.md', 'makefile', 'gnumakefile'}:
            continue
        if name.startswith(('compose', 'docker-compose')):
            continue
        if writable:
            rules[str(path.resolve())] = 'write'
    for name in ('.env', '.env.*', '**/.env', '**/.env.*'):
        rules[str(root/name)] = 'deny'
    # Plans may write artifacts or product documentation, but not the brief or workflow rules.
    if writable:
        docs = root/'docs'
        plan = docs/'plan'
        if docs.is_dir() and not docs.is_symlink():
            for path in docs.iterdir():
                if path.name not in {'brief', 'plan'} and not path.is_symlink():
                    rules[str(path)] = 'write'
        if plan.is_dir() and not plan.is_symlink() and not docs.is_symlink():
            for path in plan.iterdir():
                if path.name != 'workflow' and not path.is_symlink():
                    rules[str(path)] = 'write'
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
            '-c', 'shell_environment_policy.inherit="none"',
            '-c', 'shell_environment_policy.set={PATH="/usr/bin:/bin", LANG="C.UTF-8"}',
            '-c', 'permissions.workflow.network.enabled=false',
            '-c', filesystem(Path.cwd().resolve(), mode == 'workspace-write'), '-']
    os.execvp(bin_path, args)


if __name__ == '__main__':
    main()
