"""Durable model-availability facts and trusted classification of one failed model invocation (model-recovery, 13/12/2026).

Evidence is trusted only from the channel the model cannot write:
  * claude: the final top-level ``{"type":"result", ...}`` object of ``claude -p --output-format json`` on **stdout**
    (``is_error`` plus ``api_error_status``). The ``result`` text of a non-error result is model prose and is never read.
  * opencode: the wrapper's out-of-band failure record (``COOK2_OC_FAILURE_FILE``, written by opencode.sh outside the sandbox from
    structured error events only).
The shared human log, tool output, model prose and a JSON object quoted inside text are never evidence. A run that exited 0 is a
success; a time limit is ``timeout`` (ambiguous side effects: ``reconcile_required``, never proof the provider is unavailable).

Classes: success | quota (exhaustion, switch allowed) | transient (rate limit without a usage limit, 5xx, network: no switch,
not exhaustion) | timeout | execution (everything else: logic, test, tool failure, unknown). Unknown is never exhausted.

A fact is an ordinary Store event ``model-availability:<run_id>:<attempt>`` written only when Jev is enabled (mode != off):
no prompt, log text, session id or provider message. Only ``quota`` facts make a route (provider + model, never the whole
provider: the trusted source names no account) unavailable, until an explicit ``expires_at`` (clamped to 24 h) or, absent that,
``observed_at`` + the 300 minute provider hold of opencode.sh. Informational facts are stored ``acked`` (no wake, no case);
actionable ones (never-downgrade/pinned/last-candidate quota, timeout needing reconciliation) stay ``pending``.
"""
import argparse
import datetime
import json
import math
import os
from pathlib import Path
import re
import sys
import time
import zoneinfo

HOLD_S = 300 * 60
RESERVE_RECHECK_S = 60
RESET_MARGIN_S = 60   # a hold taken from the provider's own reset time ends one minute after it
MAX_HOLD_S = 24 * 3600
CLASSES = ("quota", "transient", "timeout", "execution")
REASONS = ("usage_limit", "rate_limited", "server_error", "network", "time_limit", "no_route", "exit_nonzero", "error", "leader_reserve")
IDENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
# Matched only against the message of an error result (never against model prose or success results).
RATE = re.compile(r"rate[ _-]?limit|too many requests", re.I)
QUOTA = re.compile(r"usage[ _-]?limit|(hour|daily|weekly|monthly)[ -]limit|quota|insufficient[ _-]?(balance|credit|funds)|exceeded your|"
                   r"billing|hit your [^.|]{0,40}limit|credit balance|out of [a-z ]{0,20}usage", re.I)
NETWORK = re.compile(r"ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network (error|is unreachable)|"
                     r"overloaded|temporarily unavailable|service unavailable|bad gateway|gateway time-?out", re.I)


def classify_message(status, text):
    """(failure_class, reason) of one provider error: its HTTP status and message, both from a trusted error object."""
    status = status if type(status) is int else None
    text = text if isinstance(text, str) else ""
    if RATE.search(text):   # "Rate limit reached for ... per min" is a short wait, not an empty quota (same order as opencode.sh)
        return "transient", "rate_limited"
    if QUOTA.search(text) or status == 402:
        return "quota", "usage_limit"
    if status == 429:
        return "transient", "rate_limited"
    if status is not None and (status in (408, 425) or 500 <= status <= 599):
        return "transient", "server_error"
    if NETWORK.search(text):
        return "transient", "network"
    return "execution", "error"


RESET = re.compile(r"resets\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)?\s*\(([A-Za-z]+(?:/[A-Za-z0-9_+-]+)+|UTC)\)", re.I)


def parse_reset(text, now):
    """Epoch of the next reset a provider names in its own error message ("... resets 5pm (Asia/Saigon)"), else None.

    Only called on the message of a trusted error result. The hold used to be a flat 300 minutes, which kept a route out for
    hours after the provider's own reset (S22-01, 17/12/2026: Sonnet held until 19:46 for a 17:00 reset)."""
    m = RESET.search(text) if isinstance(text, str) else None
    if not m:
        return None
    hour, minute, meridiem = int(m.group(1)), int(m.group(2) or 0), (m.group(3) or "").lower()
    if meridiem:
        if not 1 <= hour <= 12:
            return None
        hour = hour % 12 + (12 if meridiem == "pm" else 0)
    if hour > 23 or minute > 59:
        return None
    try:
        tz = zoneinfo.ZoneInfo(m.group(4))
    except (zoneinfo.ZoneInfoNotFoundError, ValueError, OSError):
        return None
    local = datetime.datetime.fromtimestamp(now, tz)
    when = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if when.timestamp() <= now:
        when += datetime.timedelta(days=1)
    return when.timestamp()


def _objects(text):
    try:   # a whole-document result (claude's own json file); a list is claude's verbose array of messages
        whole = json.loads(text)
    except ValueError:
        whole = None
    if isinstance(whole, (dict, list)):
        for obj in (whole if isinstance(whole, list) else [whole]):
            if isinstance(obj, dict):
                yield obj
        return
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("{") and len(line) <= 1_000_000:
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if isinstance(obj, dict):
                yield obj


def claude_failure(stdout_text):
    """Classification of claude's own final result object, or None when it reports no error (or there is none)."""
    final = None
    for obj in _objects(stdout_text):
        if obj.get("type") == "result":
            final = obj
    if final is None or final.get("is_error") is not True:
        return None
    status = final.get("api_error_status")
    status = status if type(status) is int else None
    cls, reason = classify_message(status, final.get("result"))
    found = {"failure_class": cls, "reason": reason, "http_status": status}
    if cls == "quota":
        reset = parse_reset(final.get("result"), time.time())
        if reset is not None:
            found["reset_at"] = reset
    return found


def opencode_failure(path):
    """Classification of the wrapper's failure record (last well-formed line), or None."""
    try:
        text = Path(path).read_text(errors="replace")
    except OSError:
        return None
    record = None
    for obj in _objects(text):
        if isinstance(obj.get("kind"), str):
            record = obj
    if record is None:
        return None
    status = record.get("http_status")
    status = status if type(status) is int else None
    kind = record["kind"]
    if kind == "reserve":
        return {"failure_class": "quota", "reason": "leader_reserve", "http_status": status}
    if kind == "quota":
        return {"failure_class": "quota", "reason": "usage_limit", "http_status": status}
    if kind == "rate":
        return {"failure_class": "transient", "reason": "rate_limited", "http_status": status}
    if kind == "transient":
        return {"failure_class": "transient", "reason": "network" if status is None else "server_error", "http_status": status}
    if kind == "no-route":
        return {"failure_class": "execution", "reason": "no_route", "http_status": status}
    return None


def classify_attempt(backend, rc, stdout_file=None, failure_file=None):
    """The class of one finished attempt. Never raises: any doubt is ``execution``."""
    if rc == 0:
        return {"failure_class": "success", "reason": None, "http_status": None, "reconcile_required": False}
    if rc == 124:
        return {"failure_class": "timeout", "reason": "time_limit", "http_status": None, "reconcile_required": True}
    found = None
    try:
        if backend == "claude" and stdout_file:
            found = claude_failure(Path(stdout_file).read_text(errors="replace"))
        elif backend == "codex" and stdout_file:
            for event in _objects(Path(stdout_file).read_text(errors="replace")):
                if event.get('type') == 'turn.failed' and isinstance(event.get('error'), dict):
                    error = event['error']
                    status = error.get('http_status')
                    status = status if type(status) is int else None
                    message = error.get('message')
                    if isinstance(message, str) and re.search(r'\bspend[ _-]limit\b', message, re.I):
                        cls, reason = "quota", "usage_limit"
                    else:
                        cls, reason = classify_message(status, message)
                    found = {'failure_class': cls, 'reason': reason, 'http_status': status}
        elif backend == "opencode" and failure_file:
            found = opencode_failure(failure_file)
    except (OSError, ValueError):
        found = None
    found = found or {"failure_class": "execution", "reason": "exit_nonzero", "http_status": None}
    return {**found, "reconcile_required": False}


def _enabled(state_dir):
    if not state_dir:
        return False
    from .engine import settings
    return settings(state_dir)["mode"] != "off"


def record(state_dir, run_id, attempt, fact, now=None):
    """Write one availability fact. 'disabled' (Jev off: no state is touched), 'recorded', or 'exists' (idempotent retry).

    Raises ValueError for invalid input and Conflict when the id was used with a different provider/model/class."""
    from .state import Conflict, Store
    if not _enabled(state_dir):
        return "disabled"
    if not isinstance(run_id, str) or not RUN_ID.fullmatch(run_id) or type(attempt) is not int or not 1 <= attempt <= 1000:
        raise ValueError("invalid run or attempt identity")
    cls = fact.get("failure_class")
    if cls not in CLASSES:
        raise ValueError("invalid failure class")
    for key in ("provider", "backend", "model", "role"):
        if not isinstance(fact.get(key), str) or not IDENT.fullmatch(fact[key]):
            raise ValueError("invalid " + key)
    now = float(time.time() if now is None else now)
    if not math.isfinite(now):
        raise ValueError("invalid clock")
    reason = fact.get("reason") if fact.get("reason") in REASONS else None
    status = fact.get("http_status") if type(fact.get("http_status")) is int else None
    payload = {"kind": "model_availability", "failure_class": cls, "provider": fact["provider"], "backend": fact["backend"],
               "model": fact["model"], "role": fact["role"], "attempt": attempt, "observed_at": now,
               "never_downgrade": bool(fact.get("never_downgrade")), "pinned": bool(fact.get("pinned"))}
    job_id, job_run = os.environ.get('WFC_JEV_JOB_ID'), os.environ.get('WFC_JEV_JOB_RUN')
    if job_id and job_run and RUN_ID.fullmatch(job_run):
        payload.update(job_id=job_id, job_run_id=job_run)
    if reason:
        payload["reason"] = reason
    if status is not None:
        payload["http_status"] = status
    if cls == "quota":
        reserve = reason == "leader_reserve"
        reset = fact.get("reset_at")
        if reserve:
            payload["expires_at"], payload["expiry_source"] = now + RESERVE_RECHECK_S, "reserve_recheck"
        elif type(reset) in (int, float) and math.isfinite(reset) and now < reset <= now + MAX_HOLD_S:
            payload["expires_at"], payload["expiry_source"] = reset + RESET_MARGIN_S, "provider_reset"
        else:
            payload["expires_at"], payload["expiry_source"] = now + HOLD_S, "default_hold"
    reconcile = bool(fact.get("reconcile_required")) or cls == "timeout"
    if reconcile:
        payload["reconcile_required"] = True
    actionable = (reconcile or (cls == "quota" and (payload["never_downgrade"] or payload["pinned"] or bool(fact.get("blocked")))))
    event_id = "model-availability:%s:%d" % (run_id, attempt)
    store = Store(state_dir)
    with store._lock():
        state = store._read()
        existing = state["events"].get(event_id)
        if existing is not None:
            old = existing.get("payload") if isinstance(existing, dict) else None
            same = isinstance(old, dict) and all(old.get(k) == payload[k] for k in ("kind", "failure_class", "provider", "model", "role"))
            if not same:
                raise Conflict("event identity was reused with different facts")
            return "exists"
        state["events"][event_id] = {"payload": payload, "status": "pending" if actionable else "acked"}
        store._write(state)
    return "recorded"


def clear(state_dir, provider, model=None, now=None):
    """Expire the unexpired usage-limit holds of `provider` (optionally one `model`); returns how many were cleared.

    For the owner who has fixed the cause (a new login, a topped-up plan): a hold records a provider message, never an
    account, so it outlives the account change. A leader-reserve hold is a different mechanism and is left alone."""
    from .state import Store
    if not isinstance(provider, str) or not IDENT.fullmatch(provider) or (model is not None and not IDENT.fullmatch(str(model))):
        raise ValueError("invalid provider or model")
    now = float(time.time() if now is None else now)
    store = Store(state_dir)
    cleared = 0
    with store._lock():
        state = store._read()
        for event in state.get("events", {}).values():
            p = event.get("payload") if isinstance(event, dict) else None
            if (not isinstance(p, dict) or p.get("kind") != "model_availability" or p.get("failure_class") != "quota"
                    or p.get("provider") != provider or (model is not None and p.get("model") != model)
                    or p.get("reason") == "leader_reserve"):
                continue
            seen = p.get("observed_at")
            if type(seen) not in (int, float) or not math.isfinite(seen):
                continue
            until = p.get("expires_at")
            if type(until) not in (int, float) or not math.isfinite(until):
                until = seen + HOLD_S
            if min(max(until, seen), seen + MAX_HOLD_S) > now:
                p["expires_at"], p["expiry_source"] = seen, "cleared_by_owner"
                cleared += 1
        if cleared:
            store._write(state)
    return cleared


def unavailable(state_dir, now):
    """{(provider, model): expires_at} of every unexpired quota fact. Malformed or foreign events are ignored."""
    from .state import Store
    return unavailable_facts(Store(state_dir).read(), now)


def unavailable_facts(state, now, purpose="worker"):
    """Same projection for callers already holding the Store lock; never reacquire flock."""
    result = {}
    for event in state.get('events', {}).values():
        p = event.get("payload") if isinstance(event, dict) else None
        if not isinstance(p, dict) or p.get("kind") != "model_availability" or p.get("failure_class") != "quota":
            continue
        provider, model, seen = p.get("provider"), p.get("model"), p.get("observed_at")
        if (not isinstance(provider, str) or not isinstance(model, str) or type(seen) not in (int, float)
                or not math.isfinite(seen)):
            continue
        if purpose == 'leader' and p.get('reason') == 'leader_reserve':
            continue
        until = p.get("expires_at")
        if type(until) not in (int, float) or not math.isfinite(until):
            until = seen + HOLD_S
        until = min(max(until, seen), seen + MAX_HOLD_S)
        if until > now:
            models = {model}
            if provider == 'opencode-go' and p.get('reason') == 'leader_reserve':
                import router
                from .routing import ordinary_routes
                models.update(m for p, m in ordinary_routes(router.load()) if p == provider)
            for candidate in models:
                key = (provider, candidate)
                result[key] = max(result.get(key, 0), until)
    return result


def apply(result, directory, now, ordinary=None):
    """Move a resolved route off routes reported exhausted. Only the route's own ordered candidates are used (never a new route);
    a never-downgrade or pinned route is not passed here. Unreadable state is not exhaustion."""
    try:
        gone = unavailable(directory, now)
    except (OSError, ValueError):
        return {**result, "availability": {"unreadable": True}}
    if not gone:
        return result
    fields = ("provider", "backend", "model", "effort", "max_budget_usd", "timeout_s")
    candidates = [{k: result[k] for k in fields}] + list(result.get("fallback", []))
    skipped = [c for c in candidates if (c["provider"], c["model"]) in gone]
    if not skipped:
        return result
    usable = [c for c in candidates if (c["provider"], c["model"]) not in gone
              and (ordinary is None or c is candidates[0] or (c["provider"], c["model"]) in ordinary)]
    note = {"skipped": [{"provider": c["provider"], "model": c["model"],
                         "expires_at": gone[(c["provider"], c["model"])]} for c in skipped]}
    if not usable:
        return {**result, "availability": {**note, "all_unavailable": True}}
    return {**result, **{k: usable[0][k] for k in fields}, "fallback": usable[1:], "availability": note}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("fallback-deadline")
    c = sub.add_parser("classify")
    c.add_argument("--backend", choices=("claude", "opencode", "codex"), required=True)
    c.add_argument("--rc", type=int, required=True)
    c.add_argument("--stdout-file")
    c.add_argument("--failure-file")
    k = sub.add_parser("clear")
    k.add_argument("--state-dir", required=True)
    k.add_argument("--provider", required=True)
    k.add_argument("--model")
    r = sub.add_parser("record")
    for key in ("state-dir", "run-id", "provider", "backend", "model", "role", "class"):
        r.add_argument("--" + key, required=True)
    r.add_argument("--attempt", type=int, required=True)
    r.add_argument("--reason", default="")
    r.add_argument("--http-status", default="")
    r.add_argument("--reset-at", default="")
    for key in ("never-downgrade", "pinned", "blocked", "reconcile"):
        r.add_argument("--" + key, choices=("0", "1"), default="0")
    args = p.parse_args(argv)
    if args.command == "fallback-deadline":
        result = json.load(sys.stdin)
        deadlines = [result.get("last_resort_until", time.time() + HOLD_S)]
        deadlines.extend(item["expires_at"] for item in (result.get("availability") or {}).get("skipped", []))
        print(int(min(deadlines)))
        return 0
    if args.command == "classify":
        got = classify_attempt(args.backend, args.rc, args.stdout_file, args.failure_file)
        print(got["failure_class"], got["reason"] or "-", got["http_status"] if got["http_status"] is not None else "-",
              int(got["reset_at"]) if got.get("reset_at") else "-")
        return 0
    if args.command == "clear":
        print(clear(args.state_dir, args.provider, args.model))
        return 0
    status = int(args.http_status) if args.http_status.isdigit() else None
    fact = {"provider": args.provider, "backend": args.backend, "model": args.model, "role": args.role,
            "failure_class": getattr(args, "class"), "reason": args.reason or None, "http_status": status,
            "never_downgrade": args.never_downgrade == "1", "pinned": args.pinned == "1", "blocked": args.blocked == "1",
            "reconcile_required": args.reconcile == "1"}
    if args.reset_at.isdigit():
        fact["reset_at"] = float(args.reset_at)
    print(record(args.state_dir, args.run_id, args.attempt, fact))
    return 0


if __name__ == "__main__":
    # Run by dispatch.sh as `python3 -I` (which also ignores PYTHONPYCACHEPREFIX): the package imported below must not come from
    # bytecode kept beside the sources, which a sandboxed writer could have planted (review B2).
    sys.dont_write_bytecode = True
    sys.pycache_prefix = "/dev/null"
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))   # scripts/wfcoc: `router`, package `jev`
    from jev import availability as _module
    try:
        sys.exit(_module.main())
    except (OSError, ValueError, TypeError, KeyError) as exc:   # Conflict is a ValueError
        print("availability: %s" % exc.__class__.__name__ + ": " + str(exc)[:200], file=sys.stderr)
        sys.exit(2)
