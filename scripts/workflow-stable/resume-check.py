#!/usr/bin/env python3
"""May a parked leader session be resumed instead of replaced by a fresh one? (scripts/cook2-runner.sh wake_leader)

    scripts/workflow-stable/resume-check.py <transcript.jsonl> [max quiet minutes, 55] [max context tokens, 150000]

Exit 0: resume. Exit 1 with the reason on stdout: start a fresh session. A resume reads the old conversation back from the
prompt cache at a tenth of the input price, but the cache lives one hour: after that the whole conversation is written again
at twice the price, more than a fresh session costs. A large context is re-read on every call, so past the limit a fresh
session (state lives in files) is cheaper too.
"""
import json
import os
import sys
import time


def last_context(path):
    ctx = 0
    for line in open(path, errors="replace"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("type") != "assistant":
            continue
        u = (d.get("message") or {}).get("usage")
        if u:
            ctx = u.get("input_tokens", 0) + u.get("cache_creation_input_tokens", 0) + u.get("cache_read_input_tokens", 0)
    return ctx


def check(path, max_min=55.0, max_ctx=150000, now=None):
    if not os.path.isfile(path):
        return False, "không thấy transcript"
    age = ((now or time.time()) - os.path.getmtime(path)) / 60
    if age >= max_min:
        return False, f"phiên nghỉ {age:.0f} phút (cache đã nguội)"
    ctx = last_context(path)
    if ctx == 0:
        return False, "transcript chưa có lượt gọi nào"
    if ctx >= max_ctx:
        return False, f"context {ctx // 1000}k token"
    return True, f"context {ctx // 1000}k token, nghỉ {age:.0f} phút"


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("usage: resume-check.py <transcript.jsonl> [max quiet minutes] [max context tokens]")
    ok, why = check(sys.argv[1], float(sys.argv[2]) if len(sys.argv) > 2 else 55.0, int(sys.argv[3]) if len(sys.argv) > 3 else 150000)
    print(why)
    sys.exit(0 if ok else 1)
