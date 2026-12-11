#!/usr/bin/env python3
"""Print one usage line for a finished cook2 session, from its Claude Code transcript.

    scripts/cook2-usage.py <project transcript dir> <session uuid> <task> <phase> <why closed> [seen file]

With a seen file, only API messages not counted before are counted, and their ids are added to the file; nothing new, no line.
The sprint leader keeps ONE session for the whole sprint (owner rule 11/12/2026), so its usage is recorded several times (each
rotation and runner exit) from the same growing transcript: without the file every line would count the whole conversation again.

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
    """{message id: (model, usage)}"""
    seen = {}
    for line in open(path, errors="replace"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        m = d.get("message") or {}
        if d.get("type") == "assistant" and m.get("model") not in (None, "<synthetic>") and m.get("usage"):
            seen[m.get("id") or d.get("uuid")] = (m["model"], m["usage"])
    return seen


def eq(u):
    return (u.get("input_tokens", 0) + 1.25 * u.get("cache_creation_input_tokens", 0)
            + 0.1 * u.get("cache_read_input_tokens", 0) + 5 * u.get("output_tokens", 0))


def k(n):
    return f"{n / 1000:.0f}k"


root, sid, task, phase, why = sys.argv[1:6]
seen_file = sys.argv[6] if len(sys.argv) > 6 else ""
counted = set()
if seen_file and os.path.exists(seen_file):
    counted = set(open(seen_file).read().split())
fresh = []


def new(key, items):
    out = []
    for mid, mu in items.items():
        if f"{key}:{mid}" not in counted:
            out.append(mu)
            fresh.append(f"{key}:{mid}")
    return out


main = new("main", usage(os.path.join(root, sid + ".jsonl")))
ctx = [u.get("input_tokens", 0) + u.get("cache_creation_input_tokens", 0) + u.get("cache_read_input_tokens", 0) for _, u in main]
sub = collections.Counter()
for f in glob.glob(os.path.join(root, sid, "subagents", "*.jsonl")):
    for model, u in new("sub:" + os.path.basename(f), usage(f)):
        sub[model.replace("claude-", "")] += eq(u)
if seen_file:
    if not fresh:
        sys.exit(0)
    with open(seen_file, "a") as fh:
        fh.write("\n".join(fresh) + "\n")
subs = " ".join(f"{m}={k(v)}" for m, v in sub.most_common()) or "none"
now = dt.datetime.now(dt.timezone.utc).strftime("%FT%TZ")
print(f"- {now} {task} {phase} session={sid[:8]} turns={len(main)} ctx_max={k(max(ctx, default=0))} "
      f"main_eq={k(sum(eq(u) for _, u in main))} sub_eq[{subs}] closed: {why}")
