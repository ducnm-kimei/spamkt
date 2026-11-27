#!/usr/bin/env python3
"""Phone command channel for workflow-stable (owner request 27/11/2026).

Listens to an ntfy topic (COOK_NTFY_CMD_URL) and runs a FIXED set of commands, answering on the notification topic
(COOK_NTFY_URL). Both URLs, and the PIN (COOK_NTFY_PIN), come from the environment or from <main>/.cook/notify.env.

  help | status | prs
  merge <PR> <pin>            merge-pr.sh <PR> --auto R3 --reviewed <head sha>   (the normal gate: security-review comment, full tests)
  stop <T> <pin>              make cook2-stop T=<T>
  restart <T> <pin>           scripts/workflow-stable/restart-runner.sh <T>
  start <T> [oc|ocfull] <pin> make workflow-stable-bg | -oc | -ocfull T=<T>
  pause <pin>                 make cook2-pause

Safety: every command that changes something needs the PIN (a topic name alone is not enough); commands are parsed into argument
lists (no shell), targets are matched against strict patterns; there is NO --owner merge, no force, no free-form command, and the
merge goes through the same gate script as a manual merge. Anyone who knows the topic AND the PIN can run these commands: keep both secret.
"""
import hmac
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

TARGET = re.compile(r"^S[0-9]{1,3}(-[0-9]{1,3}[a-z]?)?$")
PR = re.compile(r"^[0-9]{1,6}$")
MODES = {"": "workflow-stable-bg", "oc": "workflow-stable-oc", "ocfull": "workflow-stable-ocfull"}
HELP = ("status | prs | merge <PR> <pin> | stop <T> <pin> | restart <T> <pin> | start <T> [oc|ocfull] <pin> | pause <pin>\n"
        "T = S7 (sprint) or S7-05 (task). merge uses the normal gate (--auto R3, needs the security-review comment).")


def parse(text, pin):
    """-> (kind, payload): ('help'|'run'|'merge'|'error', ...). Pure; no side effects."""
    words = text.strip().split()
    if not words:
        return "error", "empty command"
    cmd, args = words[0].lower(), words[1:]
    if cmd in ("help", "?"):
        return "help", HELP
    if cmd == "status" and not args:
        return "run", ["make", "cook2-lanes"]
    if cmd == "prs" and not args:
        return "run", ["gh", "pr", "list", "--state", "open", "--limit", "15", "--json", "number,title",
                        "-q", '.[]|"#\\(.number) \\(.title)"']
    if cmd not in ("merge", "stop", "restart", "start", "pause"):
        return "error", "unknown command (try: help)"
    if not pin:
        return "error", "no PIN configured on the machine: state-changing commands are disabled"
    if not args or not hmac.compare_digest(args[-1].encode(), pin.encode()):
        return "error", "PIN missing or wrong"
    args = args[:-1]
    if cmd == "pause" and not args:
        return "run", ["make", "cook2-pause"]
    if cmd == "merge" and len(args) == 1 and PR.match(args[0]):
        return "merge", args[0]
    if cmd in ("stop", "restart") and len(args) == 1 and TARGET.match(args[0]):
        if cmd == "stop":
            return "run", ["make", "cook2-stop", "T=" + args[0]]
        return "run", ["scripts/workflow-stable/restart-runner.sh", args[0]]
    if cmd == "start" and 1 <= len(args) <= 2 and TARGET.match(args[0]) and (len(args) == 1 or args[1].lower() in MODES):
        mode = args[1].lower() if len(args) == 2 else ""
        return "run", ["make", MODES[mode], "T=" + args[0]]
    return "error", "bad arguments (try: help)"


def read_env_file(main):
    out = {}
    try:
        for line in open(os.path.join(main, ".cook", "notify.env")):
            k, _, v = line.strip().partition("=")
            if k.startswith("COOK_NTFY"):
                out[k] = v
    except OSError:
        pass
    return out


def post(url, text):
    try:
        req = urllib.request.Request(url, data=text.encode()[:3500], headers={"Title": "cook2 command"})
        urllib.request.urlopen(req, timeout=15).read()
    except Exception as e:  # never let a failed reply stop the listener
        print("reply failed:", e, file=sys.stderr)


def run(argv, main, timeout=170):
    try:
        r = subprocess.run(argv, cwd=main, capture_output=True, text=True, timeout=timeout)
        out = (r.stdout + r.stderr).strip()
        return ("OK" if r.returncode == 0 else "exit %d" % r.returncode) + "\n" + out[-3000:]
    except subprocess.TimeoutExpired:
        return "timeout after %ds (the command may still be running)" % timeout
    except Exception as e:
        return "failed: %s" % e


def do_merge(pr, main):
    r = subprocess.run(["gh", "pr", "view", pr, "--json", "headRefOid", "-q", ".headRefOid"], cwd=main, capture_output=True, text=True, timeout=30)
    sha = r.stdout.strip()
    if r.returncode != 0 or not re.match(r"^[0-9a-f]{40}$", sha):
        return "cannot read the head of PR #%s" % pr
    return run(["scripts/merge-pr.sh", pr, "--auto", "R3", "--reviewed", sha], main)


def fresh(e, seen, started):
    """True for a real, new command message: event 'message', not handled before, not older than this run (a reconnect or a
    server restart must never replay an old command)."""
    if e.get("event") != "message" or not e.get("message") or not e.get("id") or e["id"] in seen:
        return False
    return int(e.get("time", 0)) >= started


def handle(text, main, reply, pin):
    kind, payload = parse(text, pin)
    if kind in ("help", "error"):
        reply(payload)
    elif kind == "merge":
        reply("merging #%s ..." % payload)
        reply(do_merge(payload, main))
    else:
        reply("running: " + " ".join(payload[:3]))
        reply(run(payload, main))


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    main_co = subprocess.run(["git", "-C", here, "worktree", "list", "--porcelain"], capture_output=True, text=True).stdout.split("\n")[0].replace("worktree ", "", 1)
    cfg = {**read_env_file(main_co), **{k: v for k, v in os.environ.items() if k.startswith("COOK_NTFY")}}
    cmd_url, reply_url, pin = cfg.get("COOK_NTFY_CMD_URL", ""), cfg.get("COOK_NTFY_URL", ""), cfg.get("COOK_NTFY_PIN", "")
    if not cmd_url or not reply_url:
        sys.exit("ntfy-listen: COOK_NTFY_CMD_URL and COOK_NTFY_URL are required (.cook/notify.env)")
    if cmd_url.rstrip("/") == reply_url.rstrip("/"):
        sys.exit("ntfy-listen: COOK_NTFY_CMD_URL must differ from COOK_NTFY_URL (the replies would be read as commands)")
    reply = lambda t: post(reply_url, t)
    started = int(time.time())
    since, backoff, seen = str(started), 2, set()
    print("ntfy-listen: listening, main checkout %s" % main_co, flush=True)
    while True:
        try:
            with urllib.request.urlopen(urllib.request.Request("%s/json?since=%s" % (cmd_url, since)), timeout=120) as resp:
                backoff = 2
                for raw in resp:
                    try:
                        e = json.loads(raw)
                    except ValueError:
                        continue
                    if fresh(e, seen, started):   # open/keepalive events carry ids that are not in ntfy's cache: never use them as `since`
                        seen.add(e["id"])
                        since = e["id"]
                        handle(e["message"], main_co, reply, pin)
        except Exception as ex:
            print("ntfy-listen: reconnecting (%s)" % ex, file=sys.stderr, flush=True)
            time.sleep(backoff)
            backoff = min(backoff * 2, 60)


if __name__ == "__main__":
    main()
