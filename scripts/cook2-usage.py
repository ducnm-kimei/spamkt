#!/usr/bin/env python3
"""Print one usage line for a finished cook2 session, from its Claude Code transcript.

    scripts/cook2-usage.py <project transcript dir> <session uuid> <task> <phase> <why closed>

Tokens are counted once per API message. eq is a comparison figure, not a price: input + 1.25 x cache
write + 0.1 x cache read + 5 x output, with no difference between models.
"""
import collections
import datetime as dt
import glob
import json
import os
import sys


def usage(path):
    seen = {}
    for line in open(path, errors="replace"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        m = d.get("message") or {}
        if d.get("type") == "assistant" and m.get("model") not in (None, "<synthetic>") and m.get("usage"):
            seen[m.get("id") or d.get("uuid")] = (m["model"], m["usage"])
    return seen.values()


def eq(u):
    return (u.get("input_tokens", 0) + 1.25 * u.get("cache_creation_input_tokens", 0)
            + 0.1 * u.get("cache_read_input_tokens", 0) + 5 * u.get("output_tokens", 0))


def k(n):
    return f"{n / 1000:.0f}k"


root, sid, task, phase, why = sys.argv[1:6]
main = list(usage(os.path.join(root, sid + ".jsonl")))
ctx = [u.get("input_tokens", 0) + u.get("cache_creation_input_tokens", 0) + u.get("cache_read_input_tokens", 0) for _, u in main]
sub = collections.Counter()
for f in glob.glob(os.path.join(root, sid, "subagents", "*.jsonl")):
    for model, u in usage(f):
        sub[model.replace("claude-", "")] += eq(u)
subs = " ".join(f"{m}={k(v)}" for m, v in sub.most_common()) or "none"
now = dt.datetime.now(dt.timezone.utc).strftime("%FT%TZ")
print(f"- {now} {task} {phase} session={sid[:8]} turns={len(main)} ctx_max={k(max(ctx, default=0))} "
      f"main_eq={k(sum(eq(u) for _, u in main))} sub_eq[{subs}] closed: {why}")
