#!/usr/bin/env python3
"""cook3: read one `claude -p --output-format json` result.

usage: result.py <result.json> <report.log>
Appends the implementer's report (the "result" field, or the raw tail when there is no JSON: timeout, crash) to
<report.log> and prints one usage line for metrics.md: in=… cache_read=… out=… cost_usd=… turns=…
"""
import json
import sys

raw = open(sys.argv[1], errors="replace").read()
with open(sys.argv[2], "a") as log:
    try:
        d = json.loads(raw)
        log.write(str(d.get("result", "")) + "\n")
        u = d.get("usage") or {}
        print("in=%s cache_read=%s out=%s cost_usd=%s turns=%s" % (
            u.get("input_tokens"), u.get("cache_read_input_tokens"), u.get("output_tokens"),
            d.get("total_cost_usd"), d.get("num_turns")))
    except ValueError:
        log.write(raw[-4000:] + "\n")
        print("usage n/a (no JSON result: timeout or error)")
