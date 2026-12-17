#!/usr/bin/env python3
"""Token and cost report of one wfcoc target, from numeric attempt receipts only (no prompts, no prose).

    scripts/wfcoc/usage-report.py <target> [--root DIR] [--main-root DIR]

Reads, under <root>/.cook2/<target>/ (default root: the current directory):
  usage-receipts/*.json            written by dispatch.sh for every brainstorm/plan/review/code attempt
  jev/jobs/*/model-receipts/*.json written by Jev jobs (only when Jev is on for the target)
and <main-root>/.cook2/make-cook2-<target>.out for the leader wake-ups (main-root defaults to root; a sprint worktree has its
receipts under its own root while the runner output stays in the main checkout) (one line per wake: leader-tick ... có việc cần phán đoán).

A receipt is one model attempt. A fallback chain is several attempts of one run (same run_id), so `runs` counts run_id and
`attempts` counts receipts. OpenCode reports no USD cost: shown as n/a, never estimated.
"""
import argparse
import collections
import glob
import json
import os
import re
import sys


def receipts(base):
    seen = {}
    for pattern in ("usage-receipts/*.json", "jev/jobs/*/model-receipts/*.json"):
        for path in sorted(glob.glob(os.path.join(base, pattern))):
            try:
                with open(path, encoding="utf-8") as stream:
                    data = json.load(stream)
            except (OSError, ValueError):
                continue
            if isinstance(data, dict) and data.get("role"):
                seen[path] = data
    return list(seen.values())


def number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def summarize(items):
    rows = collections.OrderedDict()
    for item in items:
        key = (item.get("role", "?"), "%s/%s" % (item.get("provider", "?"), item.get("model", "?")))
        row = rows.setdefault(key, {"attempts": 0, "runs": set(), "failed": 0, "cache_write": 0, "cache_read": 0,
                                    "input": 0, "output": 0, "cost": 0.0, "cost_known": 0})
        usage = item.get("usage") or {}
        row["attempts"] += 1
        row["runs"].add(item.get("run_id") or id(item))
        row["failed"] += item.get("failure_class") not in ("success", None)
        row["input"] += number(usage.get("input_tokens")) or 0
        row["cache_write"] += number(usage.get("cache_write_tokens")) or 0
        row["cache_read"] += number(usage.get("cache_read_tokens")) or 0
        row["output"] += number(usage.get("output_tokens")) or 0
        cost = number(item.get("reported_cost_usd"))
        if cost is not None:
            row["cost"] += cost
            row["cost_known"] += 1
    return rows


WAKE = re.compile(r"leader-tick: có việc cần phán đoán \((.*?)\); mở phiên leader")
KIND = re.compile(r"\b(SLOT|PLAN|FIX|RED|RERUN|GATE|LANE|LOCK|OPEN|PREP|RESULT|DONE)\b")


def wakes(path):
    counts, total = collections.Counter(), 0
    try:
        lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        return None
    for line in lines:
        match = WAKE.search(line)
        if not match:
            continue
        total += 1
        kinds = set(KIND.findall(match.group(1))) or {"other"}
        counts["+".join(sorted(kinds))] += 1
    return total, counts


def render(target, rows, wake):
    out = ["# Usage %s" % target, ""]
    if rows:
        out.append("| role | model | runs | attempts | failed | cache write | cache read | output | cost USD |")
        out.append("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for (role, model), r in sorted(rows.items(), key=lambda kv: -kv[1]["cost"]):
            cost = "%.2f" % r["cost"] if r["cost_known"] == r["attempts"] else (
                "%.2f+n/a" % r["cost"] if r["cost_known"] else "n/a")
            out.append("| %s | %s | %d | %d | %d | %d | %d | %d | %s |" % (
                role, model, len(r["runs"]), r["attempts"], r["failed"], r["cache_write"], r["cache_read"],
                r["output"], cost))
        known = sum(r["cost"] for r in rows.values())
        unknown = sum(r["attempts"] - r["cost_known"] for r in rows.values())
        out += ["", "Reported cost: %.2f USD over %d attempts%s." % (
            known, sum(r["attempts"] for r in rows.values()),
            "; %d attempts have no reported cost (OpenCode), not estimated" % unknown if unknown else "")]
    else:
        out.append("No receipts yet (dispatch.sh writes them for a real run inside a sprint).")
    out.append("")
    if wake is None:
        out.append("Leader wake-ups: no .cook2/make-cook2-%s.out." % target)
    else:
        total, counts = wake
        out.append("Leader wake-ups: %d" % total)
        out += ["- %s: %d" % (kind, n) for kind, n in counts.most_common()]
    return "\n".join(out)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("target")
    parser.add_argument("--root", default=".")
    parser.add_argument("--main-root", default=None)
    args = parser.parse_args(argv)
    if not re.fullmatch(r"S\d+(-\d+[a-z]?)?", args.target):
        parser.error("target looks like S21 or S21-05")
    base = os.path.join(args.root, ".cook2", args.target)
    print(render(args.target, summarize(receipts(base)),
                 wakes(os.path.join(args.main_root or args.root, ".cook2", "make-cook2-%s.out" % args.target))))


if __name__ == "__main__":
    main(sys.argv[1:])
