#!/usr/bin/env python3
"""How does the ONE leader session go on? (scripts/cook2-runner.sh leader_continue)

    scripts/workflow-stable/resume-check.py <transcript.jsonl> [compact at context tokens, 120000]

Prints "<plan> <why>", exit 0:
  resume   continue the same conversation (claude --bg --resume) with a short prompt;
  compact  same, but run /compact in that conversation first: its context reached the limit;
  fresh    nothing to continue (no transcript, no call yet): the runner opens one fresh session.

Owner rule 11/12/2026: the leader keeps one session for the whole sprint, so a cold prompt cache or a long pause is no
reason for a fresh session any more; a large context is compacted in place instead. Usage after the last /compact
(a compact_boundary line) is what counts: a just-compacted conversation with no call since is small, not empty.
"""
import json
import os
import sys


def last_context(path):
    """(tokens of the last call, compacted since then)"""
    ctx, compacted = 0, False
    for line in open(path, errors="replace"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("type") == "system" and d.get("subtype") == "compact_boundary":
            ctx, compacted = 0, True
            continue
        if d.get("type") != "assistant":
            continue
        u = (d.get("message") or {}).get("usage")
        if u:
            ctx = u.get("input_tokens", 0) + u.get("cache_creation_input_tokens", 0) + u.get("cache_read_input_tokens", 0)
    return ctx, compacted


def plan(path, compact_ctx=120000):
    if not os.path.isfile(path):
        return "fresh", "không thấy transcript"
    ctx, compacted = last_context(path)
    if ctx == 0 and not compacted:
        return "fresh", "transcript chưa có lượt gọi nào"
    if ctx >= compact_ctx:
        return "compact", f"context {ctx // 1000}k token: nén rồi tiếp tục"
    return "resume", f"context {ctx // 1000}k token" + (" sau khi nén" if compacted else "")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("usage: resume-check.py <transcript.jsonl> [compact at context tokens]")
    p, why = plan(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 120000)
    print(p, why)
