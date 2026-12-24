#!/usr/bin/env python3
"""Owner command once the cause of a quota stop is fixed (a new login, a topped-up plan, the provider's reset).

  python3 scripts/wfcoc/quota-recover.py <target> --root <control worktree> [--provider claude]

Does by one command what S22-01 (17/12/2026) needed by hand, three leader sessions and an hour:
  1. expires the target's unexpired usage-limit holds of the provider in its Jev state (a hold records a provider message, never
     an account, so it outlives a login change; the provider's own reset time already ends a fresh hold, see availability.py);
  2. a target parked at step `needs_owner` only because of quota (`step_before_owner` ends with `_pending_quota`) goes back to
     that step, and a note in sprint-report.md tells the next leader session to run the stage again instead of asking the owner.
It never starts or stops a runner: the owner restarts it (make cook2-stop T=<target>, then the usual make wfcoc...)."""
import argparse
import datetime
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from jev import availability  # noqa: E402

TARGET = re.compile(r"^S\d+(-\d+[a-z]?)?$")


def _write_json(path, value):
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False)
    os.replace(tmp, path)


def recover(target_dir, provider="claude", now=None):
    """{'cleared': holds expired, 'restored': the step put back or None}. Raises ValueError for bad input."""
    target_dir = Path(target_dir)
    if not target_dir.is_dir():
        raise ValueError("no such target directory: %s" % target_dir)
    now = time.time() if now is None else now
    jev = target_dir / "jev"
    cleared = availability.clear(jev, provider, now=now) if (jev / "state.json").is_file() else 0
    restored = None
    state_file = target_dir / "state.json"
    if state_file.is_file():
        state = json.loads(state_file.read_text(encoding="utf-8"))
        before = state.get("step_before_owner")
        if state.get("step") == "needs_owner" and isinstance(before, str) and before.endswith("_pending_quota"):
            state["step"] = before
            state.pop("step_before_owner", None)
            state["updated_at"] = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            _write_json(state_file, state)
            restored = before
            stamp = datetime.datetime.fromtimestamp(now).strftime("%Y-%m-%d %H:%M")
            with (target_dir / "sprint-report.md").open("a", encoding="utf-8") as report:
                report.write(
                    "\n## Cập nhật %s — chủ dự án đã xử lý nguyên nhân hết hạn mức, chạy lại ngay\n"
                    "- `make wfcoc-quota-recover` đã đặt hết hạn %d hold quota của %s trong `jev/state.json` và đưa `state.json` "
                    "về bước `%s`. KHÔNG còn cần chủ dự án quyết.\n"
                    "- Việc cần làm: chạy lại đúng bước đang chờ (dispatch brainstorm/plan/code như trước). Chỉ đánh dấu "
                    "needs_owner lại nếu lượt chạy MỚI thật sự báo hết hạn mức.\n" % (stamp, cleared, provider, restored))
    return {"cleared": cleared, "restored": restored}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("target")
    p.add_argument("--root", required=True, help="the target's control worktree")
    p.add_argument("--provider", default="claude")
    args = p.parse_args(argv)
    if not TARGET.fullmatch(args.target):
        p.error("target looks like S22 or S22-01")
    got = recover(Path(args.root) / ".cook2" / args.target, args.provider)
    print("quota holds cleared (%s): %d" % (args.provider, got["cleared"]))
    print("state.json: %s" % ("back to step `%s`" % got["restored"] if got["restored"] else "not parked on quota, unchanged"))
    print("Restart the runner so a fresh leader session reads it: make cook2-stop T=%s, then the make wfcoc... line you used." % args.target)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError) as exc:
        print("quota-recover: %s: %s" % (exc.__class__.__name__, str(exc)[:200]), file=sys.stderr)
        sys.exit(2)
