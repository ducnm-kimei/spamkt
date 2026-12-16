"""Decision ledger: per-request Jev telemetry, FIFO semantic cases and safe case resolution."""
import os
from pathlib import Path
import uuid

from .artifacts import read_json, write_json
from .routing import policy_hash
from .state import Conflict

MAX_ATTEMPTS = 3  # fixed launch budget per job; retry never resets it (an amendment opens one bounded window: attempt_base)
REVIEW_FINDINGS = 'findings require verification/decision on real code'
NEGATIVE_TTL = 900  # seconds an unavailable/abstained model assessment suppresses paid retries
DIRECTIVES = ("retry", "resume", "defer", "escalate")
OPEN = ("open", "deferred")


def record_request(directory, kind, request_id, now, **fields):
    """One immutable file per paid request, written whatever happens to the decision afterwards."""
    write_json(Path(directory) / "requests" / (request_id + ".json"),
               {"schema_version": 1, "kind": kind, "request_id": request_id, "created_at": now,
                "usage": None, "failure_class": None, **fields})


def requests(directory, kind=None):
    folder = Path(directory) / "requests"
    records = [read_json(folder / n) for n in os.listdir(folder) if n.endswith(".json")] if folder.is_dir() else []
    return sorted((r for r in records if kind in (None, r.get("kind"))), key=lambda r: (r.get("created_at", 0), r.get("request_id", "")))


def negative(directory, identity, now):
    """Unexpired cached failure/abstention for this assessment identity, else None."""
    path = Path(directory) / "assessments" / "negative" / (identity + ".json")
    record = read_json(path) if path.exists() else None
    # Bounded both ways: a skewed or tampered expiry can never suppress assessment beyond one TTL.
    return record if isinstance(record, dict) and 0 < record.get("expires_at", 0) - now <= NEGATIVE_TTL else None


def remember_negative(directory, identity, failure_class, request_id, now):
    write_json(Path(directory) / "assessments" / "negative" / (identity + ".json"),
               {"failure_class": failure_class, "request_id": request_id, "expires_at": now + NEGATIVE_TTL})


def active(state):
    """Head of the FIFO queue: oldest-enqueued open case that is not deferred."""
    return min((c for c in state.setdefault("cases", []) if c["status"] == "open" and not state.get("escalated")), key=lambda c: c["seq"], default=None)


def _enqueue(state, case):
    state["case_seq"] = state.get("case_seq", 0) + 1
    case.update(status="open", seq=state["case_seq"], delivered=False)


def sync(state):
    head = active(state)
    if state.get("escalated"):
        state["status"] = "escalated"
    elif head:
        state["status"] = "needs_task_decision" if state["manifest"]["kind"] == "task" else "needs_leader_decision"
    elif str(state.get("status", "")).startswith("needs_"):
        state["status"] = "running"
    state["case"] = head


def open_case(state, reason, evidence, now):
    evidence = evidence or {}
    revision = state["manifest"]["plan_revision"]
    fingerprint = policy_hash({"reason": reason, "evidence": evidence})
    duplicate = next((c for c in state.setdefault("cases", []) if c["status"] in OPEN and c["fingerprint"] == fingerprint
                      and c["plan_revision"] == revision), None)
    if duplicate:
        return duplicate
    case = {"id": uuid.uuid4().hex, "reason": reason, "evidence": evidence, "fingerprint": fingerprint,
            "job_id": evidence.get("job_id"), "plan_revision": revision, "opened_at": now,
            "deliveries": 0, "trigger": None, "resolution": None}
    _enqueue(state, case)
    state.setdefault("cases", []).append(case)
    sync(state)
    return case


def wake(state, now):
    """Re-enqueue deferred cases whose persisted trigger fired; returns True when state changed."""
    changed = False
    for case in state.setdefault("cases", []):
        trigger = case["trigger"] if case["status"] == "deferred" else None
        if trigger and (now >= trigger["at"] if trigger["type"] == "time" else trigger["event_id"] in state["events"]):
            trigger["fired_at"] = now
            _enqueue(state, case)
            changed = True
    sync(state)
    return changed


def deliver(state, now):
    """At most one coordinator wake per activation of the head case."""
    head = active(state)
    if not head or head["delivered"]:
        return False
    head.update(delivered=True, deliveries=head["deliveries"] + 1, delivered_at=now)
    state["coordinator_wakes"] = state.get("coordinator_wakes", 0) + 1
    return True


def _trigger(t):
    if isinstance(t, dict) and (set(t) == {"type", "at"} and t["type"] == "time" and type(t["at"]) in (int, float)
                                or set(t) == {"type", "event_id"} and t["type"] == "event"
                                and isinstance(t["event_id"], str) and 0 < len(t["event_id"]) <= 200):
        return dict(t)
    raise Conflict("defer trigger must be {type: time, at} or {type: event, event_id}")


def resolve(state, case_id, directive, trigger, now):
    """Apply a coordinator directive to the delivered head case; never touches attempt counters."""
    head = active(state)
    if state.get("escalated") or not head or head["id"] != case_id or not head["delivered"]:
        raise Conflict("only the delivered head case can be resolved")
    if directive not in DIRECTIVES or (trigger is not None) != (directive == "defer"):
        raise Conflict("unknown directive, or a trigger is missing for defer / given without defer")
    job = state["jobs"].get(head["job_id"]) if head["job_id"] else None
    if directive == "retry":
        if not job or job["status"] != "needs_decision":
            raise Conflict("retry applies only to a job that is waiting on this decision")
        receipt = job.get('receipt') or {}
        if receipt.get('outcome') == 'quota':
            raise Conflict('quota requires select_model or wait_quota from the leader')
        if (job.get('kind') in ('spec', 'review', 'security') and receipt.get('outcome') == 'success'
                and receipt.get('verdict') == 'findings'
                and head['reason'] == REVIEW_FINDINGS):
            raise Conflict('review findings require a fix and a new reviewed head; retry cannot change the code')
        if job["attempts"] - job.get("attempt_base", 0) >= MAX_ATTEMPTS:
            raise Conflict("attempt budget exhausted; escalate")
        # Only the failed job returns to pending: skips/floors set by earlier receipts are untouched.
        job["status"] = "pending"
        job.pop("receipt", None)
    elif directive == "resume" and job and job["status"] == "needs_decision":
        raise Conflict("resume would strand a failed job; retry, defer or escalate")
    head.update(status={"defer": "deferred", "escalate": "escalated"}.get(directive, "resolved"),
                trigger=_trigger(trigger) if directive == "defer" else head["trigger"])
    if directive == "escalate":
        state["escalated"] = case_id
    head["resolution"] = {"directive": directive, "at": now, "state_revision": state["revision"]}
    sync(state)
    return head


def supersede(state, now, job_ids=None, case_ids=None):
    """Close only cases addressed by a content repair (legacy graph patches select all)."""
    for case in state.setdefault("cases", []):
        selected = job_ids is None or case.get('job_id') in job_ids or case['id'] in (case_ids or set())
        if case["status"] in OPEN and selected:
            case.update(status="superseded", resolution={"directive": "patch", "at": now})
    if job_ids is None or any(c['id'] == state.get('escalated') and c['status'] == 'superseded' for c in state['cases']):
        state["escalated"] = None
    sync(state)
