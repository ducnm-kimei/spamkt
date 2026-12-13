"""Immutable attempt receipts; never persist model prompts or generated prose."""
import argparse
import json
import os
from pathlib import Path
import re
import tempfile
import time
import uuid
import sys


def normalize(text, backend):
    usage = {k: None for k in ("input_tokens", "cache_write_tokens", "cache_read_tokens",
                              "output_tokens", "reasoning_tokens", "reported_total_tokens")}
    models, cost, steps, incomplete = set(), None, {}, False
    for line in text.splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        if backend == "claude" and obj.get("type") == "result":
            raw = obj.get("usage") or {}
            for dest, source in (("input_tokens", "input_tokens"), ("output_tokens", "output_tokens"),
                                 ("cache_write_tokens", "cache_creation_input_tokens"),
                                 ("cache_read_tokens", "cache_read_input_tokens")):
                usage[dest] = raw.get(source)
            models.update((obj.get("modelUsage") or {}).keys())
            cost = obj.get("total_cost_usd")
        elif backend == "opencode" and obj.get("type") == "step_finish":
            part = obj.get("part") or {}
            # A step ID is required for deduplication; missing IDs stay unknown.
            if isinstance(part, dict) and part.get("id"):
                steps[part["id"]] = part
            else:
                incomplete = True
    if steps and not incomplete:
        fields = {"input_tokens": ("input",), "output_tokens": ("output",),
                  "reasoning_tokens": ("reasoning",), "cache_read_tokens": ("cache", "read"),
                  "cache_write_tokens": ("cache", "write")}
        for field, keys in fields.items():
            values = []
            for step in steps.values():
                value = step.get("tokens", {})
                for key in keys:
                    value = value.get(key) if isinstance(value, dict) else None
                values.append(value)
            if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in values):
                usage[field] = sum(values)
        costs = [s.get("cost") for s in steps.values()]
        if all(isinstance(v, (int, float)) for v in costs):
            cost = sum(costs)
    if backend == "opencode":
        # The existing wrapper supplies only a total. Do not invent components.
        totals = re.findall(r"tokens used\s*\n\s*([0-9,]+)", text, re.I)
        if totals:
            usage["reported_total_tokens"] = int(totals[-1].replace(",", ""))
    return {"usage": usage, "resolved_models": sorted(models), "reported_cost_usd": cost}


def record(directory, metadata, output, native_output=None):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    normalized = normalize(output if native_output is None else native_output, metadata["backend"])
    if native_output is not None:
        # Model prose shares the human log, so never parse native events from it.
        totals = re.findall(r"tokens used\s*\n\s*([0-9,]+)", output, re.I)
        if totals:
            normalized["usage"]["reported_total_tokens"] = int(totals[-1].replace(",", ""))
    payload = {"schema_version": 1, **metadata, **normalized}
    payload["duration_s"] = max(0, time.time() - payload["started_at"])
    fd, tmp = tempfile.mkstemp(prefix=".attempt-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(payload, stream, ensure_ascii=False, allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        dest = directory / (uuid.uuid4().hex + ".json")
        os.replace(tmp, dest)
        return dest
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def main():
    p = argparse.ArgumentParser()
    for key in ("directory", "log", "provider", "backend", "model", "role", "run_id"):
        p.add_argument("--" + key.replace("_", "-"), required=True)
    p.add_argument("--start-line", type=int, required=True)
    p.add_argument("--started-at", type=float, required=True)
    p.add_argument("--attempt", type=int, required=True)
    p.add_argument("--exit-code", type=int, required=True)
    p.add_argument("--quota", choices=("0", "1"), default="0")
    p.add_argument("--failure-class", choices=("success", "quota", "transient", "timeout", "execution"))
    p.add_argument("--native-usage-log")
    args = p.parse_args()
    with open(args.log, encoding="utf-8", errors="replace") as stream:
        output = "".join(line for n, line in enumerate(stream) if n >= args.start_line)
    # The caller's classification (trusted evidence, see availability.py) wins; --quota stays for older callers. A time limit is
    # its own class: it never proves exhaustion and its side effects are ambiguous.
    failure = (args.failure_class or ("quota" if args.quota == "1" else "success" if args.exit_code == 0
                                      else "timeout" if args.exit_code == 124 else "execution"))
    native_output = None
    if args.native_usage_log:
        with open(args.native_usage_log, encoding="utf-8") as stream:
            native_output = stream.read()
    record(args.directory, {"run_id": args.run_id, "attempt": args.attempt,
           "target": os.environ.get("COOK2_SPRINT"), "role": args.role,
           "provider": args.provider, "backend": args.backend, "model": args.model,
           "exit_code": args.exit_code, "failure_class": failure, "started_at": args.started_at}, output, native_output)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError):
        print("receipt: unable to persist telemetry", file=sys.stderr)
        sys.exit(2)
