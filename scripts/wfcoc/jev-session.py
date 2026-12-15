#!/usr/bin/env python3
"""Small shell bridge for scoped session retention (no model calls).

  retained        --directory DIR --sid SID          exit 0 when a task coordinator retains SID
  leader-retained --file F --target T --sid SID      exit 0 when the sprint leader retains SID
  leader-plan     --file F --target T --provider P --model M --version V [--max-calls N] [--context-limit N]
                                                     print "resume <sid>" or "fresh <reason>"
  leader-bind     --file F --target T --sid SID --identity FILE --version V
                                                     record the native session a fresh leader turn opened
  leader-account  --file F --target T --turn TURN --sid SID --events FILE
                                                     account one finished CLI turn (cumulative calls/context)
  leader-forget   --file F --target T                release the identity before a renewal
  leader-usage    --file F --target T                print the retained session accounting (JSON)
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.leader import LeaderError, LeaderRegistry
from jev.sessions import all_retained_ids, data_identity


def events(path):
    out = []
    with open(path, encoding="utf-8", errors="replace") as stream:
        for line in stream:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                out.append(event)
    return out


def identity(path):
    try:
        record = json.loads(Path(path).read_text())
    except (OSError, ValueError) as exc:
        raise LeaderError("cannot read the native identity file") from exc
    if not isinstance(record, dict) or not all(
            isinstance(record.get(k), str) and record[k] for k in ("provider", "model")):
        raise LeaderError("native identity needs provider and model")
    return record["provider"], record["model"]


def compat(provider, model, version, account):
    return {"backend": "opencode", "provider": provider, "model": model, "version": version,
            "data_dir_identity": account or data_identity(provider)}


def probe(sid):
    binary = os.environ.get("COOK2_OC_BIN") or "opencode"
    try:
        return subprocess.run([binary, "export", sid], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=30).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False   # an unreadable local store cannot prove the session exists: renew on demand


p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
sub = p.add_subparsers(dest="command", required=True)
r = sub.add_parser("retained"); r.add_argument("--directory", required=True); r.add_argument("--sid", required=True)
for name in ("leader-retained", "leader-plan", "leader-bind", "leader-account", "leader-forget", "leader-usage"):
    s = sub.add_parser(name)
    s.add_argument("--file", required=True)
    s.add_argument("--target", required=True)
    if name in ("leader-retained", "leader-bind", "leader-account"):
        s.add_argument("--sid", required=True)
    if name == "leader-bind":
        s.add_argument("--identity", required=True)
        s.add_argument("--version", required=True)
    if name == "leader-plan":
        s.add_argument("--provider", required=True)
        s.add_argument("--model", required=True)
        s.add_argument("--version", required=True)
        s.add_argument("--max-calls", type=int, default=100)
        s.add_argument("--context-limit", type=int, default=120000)
        s.add_argument("--no-probe", action="store_true", help="skip the opencode export check")
    if name == "leader-account":
        s.add_argument("--turn", required=True)
        s.add_argument("--events", required=True)
a = p.parse_args()
try:
    if a.command == "retained":
        sys.exit(0 if a.sid in all_retained_ids(a.directory) else 1)
    if a.command == "leader-retained":
        sys.exit(0 if a.sid in LeaderRegistry(a.file, a.target).retained_ids() else 1)
    if a.command == "leader-usage":
        print(json.dumps(LeaderRegistry(a.file, a.target).usage(), sort_keys=True))
        sys.exit(0)
    if a.command == "leader-forget":
        LeaderRegistry(a.file, a.target).forget()
        sys.exit(0)
    if a.command == "leader-bind":
        provider, model = identity(a.identity)
        LeaderRegistry(a.file, a.target).bind(a.sid, compat(provider, model, a.version, None))
        sys.exit(0)
    if a.command == "leader-account":
        LeaderRegistry(a.file, a.target).record_turn(a.turn, a.sid, events(a.events))
        sys.exit(0)
    if a.command == "leader-plan":
        registry = LeaderRegistry(a.file, a.target, max_calls=a.max_calls, context_limit=a.context_limit)
        decision = registry.plan(compat(a.provider, a.model, a.version, None),
                                 exists=None if a.no_probe else probe)
        print(decision["action"], decision["sid"] or decision["reason"])
        sys.exit(0)
except (OSError, ValueError, LeaderError) as exc:
    print("jev-session.py: %s" % exc, file=sys.stderr)
    sys.exit(2)
