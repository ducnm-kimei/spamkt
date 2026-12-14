#!/usr/bin/env python3
"""Trusted supervised executor entrypoint; accepts identities, never shell commands."""
import argparse
import sys
from pathlib import Path
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.artifacts import write_json
from jev.executor import Executor, pin_context
from jev.jobs import RUN_ID
from jev.manifest import ID
from jev.quota import QuotaExhausted


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('root', 'state-dir', 'job-id', 'run-id'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--pin-context', action='store_true')
    parser.add_argument('--publication-file', type=Path)
    args = parser.parse_args()
    if not RUN_ID.fullmatch(args.run_id) or not all(ID.fullmatch(p) for p in args.job_id.split(':')):
        raise ValueError('invalid executor identity')
    if args.pin_context:
        print(pin_context(args.root, args.state_dir, args.job_id, args.run_id))
        return
    try:
        receipt = Executor(args.root, args.state_dir, publication_file=args.publication_file).execute(args.job_id, args.run_id)
    except QuotaExhausted as exc:
        receipt = exc.receipt
    except (OSError, ValueError, KeyError) as exc:
        receipt = {'outcome': 'failed', 'reason': str(exc)}
    path = Path(args.state_dir) / 'jobs' / args.run_id / 'result.json'
    if path.exists():
        raise ValueError('executor result already exists; reconciliation required')
    write_json(path, {'schema_version': 1, 'job_id': args.job_id, 'run_id': args.run_id, 'receipt': receipt})


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError) as exc:
        print('jev-job: ' + str(exc), file=sys.stderr)
        sys.exit(2)
