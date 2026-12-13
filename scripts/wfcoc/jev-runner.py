#!/usr/bin/env python3
"""Mechanical runner bridge. Exit 10 owns the lane; 20 verified done; 21 trial complete (not dev done); 0 legacy."""
import argparse
import json
from pathlib import Path
import sys
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.callbacks import Runner, inherit
from jev.controller import Controller
from jev.engine import settings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--target', required=True)
    parser.add_argument('--probe', action='store_true')
    parser.add_argument('--stop', action='store_true')
    parser.add_argument('--parent-state', type=Path)
    parser.add_argument('--spawn-run')
    parser.add_argument('--spawn-context')
    parser.add_argument('--attach-oc', type=Path)
    parser.add_argument('--report-handback', action='store_true')
    parser.add_argument('--wait', type=float, default=0)
    args = parser.parse_args()
    from jev.manifest import ID
    if not ID.fullmatch(args.target):
        raise ValueError('invalid callback target')
    directory = args.root/'.cook2'/args.target/'jev'
    if args.parent_state:
        print(json.dumps(inherit(args.root, args.target, args.parent_state, args.spawn_run)))
        return 0
    if args.spawn_context:
        if not (directory/'state.json').exists() or settings(directory)['mode'] != 'active':
            return 0
        state = Controller(args.root, directory).read()
        job = state.get('jobs', {}).get(args.spawn_context+':spawn', {})
        if (state.get('manifest', {}).get('target') != args.target or 'leader' not in settings(directory)['scopes']
                or job.get('status') not in ('starting', 'running')):
            return 0
        print(str(directory.resolve())+'\t'+job['run_id'])
        return 0
    runner = Runner(args.root, args.target)
    if args.report_handback:
        if (directory/'state.json').exists():
            print(json.dumps(runner.report_handback_done()))
        return 0
    if args.attach_oc:
        probe = runner.step(probe=True)
        if probe['ownership'] != 'controller':
            raise ValueError('bootstrap adoption requires active scoped ownership')
        from jev.coordinator import adopt
        adopt(args.root, args.target, args.attach_oc)
        return 10
    if args.stop:
        from jev.runtime import Runtime
        print(json.dumps(Runtime(args.root, directory).stop()))
        return 10
    result = runner.step(args.wait, probe=args.probe)
    print(json.dumps(result))
    if result['ownership'] == 'legacy':
        return 0
    if result['status'] == 'done':
        return 21 if result.get('trial') else 20  # 21: a trial finished on its candidate branch, never a dev `done`
    return 10


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print('jev-runner: '+str(exc), file=sys.stderr)
        sys.exit(2)
