#!/usr/bin/env python3
"""Jev tooling. Model routing is opt-in; no autonomous merge/spawn commands here."""
import argparse
import json
from pathlib import Path
import sys

import router
from jev.artifacts import read_json, write_json
from jev.context import render
from jev.engine import SUPPORTED_SCOPES, resolve_run, settings
from jev.state import Store


def emit(value):
    print(json.dumps(value, ensure_ascii=False, allow_nan=False))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "resolve":
        # Same role inputs as router.py; paid assessment is inside the helper,
        # not an extra coordinator tool turn. Resolve/order consume this once.
        emit(resolve_run(router.load(), router.parse(sys.argv[2:])))
        return
    p = argparse.ArgumentParser(description=__doc__)
    commands = p.add_subparsers(dest="command", required=True)
    configure = commands.add_parser("configure")
    configure.add_argument("--state-dir", required=True)
    configure.add_argument("--mode", choices=("off", "shadow", "active"), default="off")
    configure.add_argument("--scopes", default="model,code_model")
    configure.add_argument("--profiles", default="go_flash,go_glm53,claude_sonnet55,claude_opus55")
    status = commands.add_parser("status")
    status.add_argument("--state-dir", required=True)
    event = commands.add_parser("event")
    event.add_argument("--state-dir", required=True)
    event.add_argument("--id", required=True)
    event.add_argument("--payload-file", required=True)
    context = commands.add_parser("context")
    context.add_argument("--root", required=True)
    context.add_argument("--contract", required=True)
    context.add_argument("--facts", required=True)
    context.add_argument("--out-dir", required=True)
    args = p.parse_args()
    if args.command == "configure":
        scopes = list(filter(None, args.scopes.split(",")))
        profiles = list(filter(None, args.profiles.split(",")))
        policy = router.load()
        if not set(scopes) <= SUPPORTED_SCOPES:
            raise ValueError("only model/code_model are implemented; autonomous callback scopes are not enabled yet")
        if not profiles or not set(profiles) <= set(policy["jev_profiles"]):
            raise ValueError("unknown or empty model profile list")
        if any(not policy["jev_profiles"][name].get("enabled") for name in profiles):
            raise ValueError("profile provider/qualification is not ready in policy.json")
        value = {"schema_version": 1, "mode": args.mode, "scopes": scopes, "profiles": profiles}
        write_json(Path(args.state_dir) / "config.json", value)
        emit(value)
    elif args.command == "status":
        state = Store(args.state_dir).read()
        emit({"config": settings(args.state_dir), "revision": state["revision"],
              "pending_events": sum(e["status"] == "pending" for e in state["events"].values()),
              "capabilities": {"task_model_assessment": True, "context_rendering": True,
                               "autonomous_callbacks": False, "native_task_resume": False}})
    elif args.command == "event":
        emit(Store(args.state_dir).event(args.id, read_json(args.payload_file)))
    elif args.command == "context":
        result = render(args.root, read_json(args.contract), read_json(args.facts))
        directory = Path(args.out_dir)
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        output = directory / (result["phase_id"] + "-" + result["sha256"] + ".md")
        # O_EXCL preserves the pinned context of an already-running attempt.
        try:
            with output.open("x", encoding="utf-8") as stream:
                stream.write(result["text"])
        except FileExistsError:
            if output.is_symlink() or output.read_text() != result["text"]:
                raise ValueError("immutable context artifact conflict")
        emit({k: v for k, v in {**result, "path": str(output)}.items() if k != "text"})


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print("jev-cli: " + str(exc), file=sys.stderr)
        sys.exit(2)
