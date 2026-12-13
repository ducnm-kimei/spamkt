#!/usr/bin/env python3
"""Small shell bridge for scoped session retention (no model calls)."""
import argparse
import sys
from pathlib import Path
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.sessions import all_retained_ids

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('command', choices=('retained',))
p.add_argument('--directory', required=True)
p.add_argument('--sid', required=True)
a = p.parse_args()
try:
    sys.exit(0 if a.sid in all_retained_ids(a.directory) else 1)
except (OSError, ValueError):
    sys.exit(2)
