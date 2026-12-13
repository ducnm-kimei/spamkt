#!/usr/bin/env python3
"""Candidate-branch trial helper (context / base / reuse / register / config); see jev/trial.py."""
import sys
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
from jev.trial import main

if __name__ == '__main__':
    sys.exit(main())
