"""Opt-in, task-scoped model assessment boundary shared by dispatch and writer hooks."""
import json
import os
from pathlib import Path
import re
import time
import uuid

import router
from . import availability, ledger
from .artifacts import read_json, write_json
from .client import Client, JevError
from .routing import eligible, ordinary_routes, policy_hash
from .state import Store

SUPPORTED_SCOPES = {"model", "code_model", "phase", "leader", "planning_return"}
MIN_CONFIDENCE = 0.5   # WFC_JEV_MIN_CONFIDENCE overrides; below it Jev's pick is treated as an abstention (router default)
REASONS = {"abstain": "abstained", "unavailable": "Jev unavailable or invalid", "invalid": "Jev unavailable or invalid"}


def _below_floor(response):
    try:
        floor = float(os.environ.get("WFC_JEV_MIN_CONFIDENCE", MIN_CONFIDENCE))
    except ValueError:
        floor = MIN_CONFIDENCE
    confidence = response.get("confidence")
    return type(confidence) in (int, float) and confidence < floor


def settings(directory):
    file = Path(directory) / "config.json" if directory else None
    cfg = read_json(file) if file and file.exists() else {"schema_version": 1, "mode": "off", "scopes": []}
    if not isinstance(cfg, dict):
        raise ValueError("Jev config must be an object")
    mode = os.environ.get("WFC_JEV_MODE", cfg.get("mode", "off"))
    scopes = cfg.get("scopes", [])
    if (cfg.get("schema_version") != 1 or mode not in ("off", "shadow", "active")
            or not isinstance(scopes, list) or not set(scopes) <= SUPPORTED_SCOPES
            or cfg.get('coordinator_profile') not in (None, 'go_flash', 'go_glm53', 'openai_sol')):
        raise ValueError("invalid Jev config or scope not implemented yet")
    return {**cfg, "mode": mode}


def resolve_run(policy, opts, client_factory=None, clock=None):
    """The route for one role. When Jev is enabled, routes a failed invocation reported exhausted (provider + model, unexpired)
    are skipped in favour of the route's own next policy candidate; never-downgrade floors and user pins are untouched, a cached
    assessment is reused (no new paid request) and nothing outside the policy's ordinary routes is ever added."""
    directory = os.environ.get('WFC_JEV_WORKFLOW_STATE_DIR') or opts.get('state_dir') or os.environ.get('WFC_JEV_STATE_DIR')
    job_id = os.environ.get('WFC_JEV_JOB_ID')
    result = None
    if directory and job_id and settings(directory)['mode'] == 'active':
        from .quota import selected
        route = selected(policy, directory, job_id, opts['role'], now=(clock or time.time)())
        if route:
            result = router.resolve(policy, opts, jev_mode='off')
            result.update(router.descriptor(policy, route['provider'], route['model'],
                          router.budget_complexity(opts['role'], opts), int(opts.get('fix_round') or 0)))
            result.update(fallback=[], leader_selected=True)
            if 'last_resort_until' in route:
                result['last_resort_until'] = route['last_resort_until']
    if result is None:
        result = _resolve_run(policy, opts, client_factory, clock)
    if not directory or settings(directory)['mode'] == 'off':
        return result
    now = (clock or time.time)()
    owned = bool(job_id and os.environ.get('WFC_JEV_JOB_RUN'))
    gone = availability.unavailable(directory, now) if owned else {}
    key = (result['provider'], result['model'])
    if owned and key in gone:
        # An owned job never silently switches off a known exhausted primary, even when a fallback is available.
        result = {**result, 'fallback': [], 'availability': {'all_unavailable': True,
            'leader_selection_required': True, 'skipped': [
            {'provider': key[0], 'model': key[1], 'expires_at': gone[key]}]}}
    elif result.get('never_downgrade') or result.get('leader_selected') or os.environ.get('WFC_PROVIDER') or os.environ.get('WFC_MODEL'):
        return result
    else:
        result = availability.apply(result, directory, now, ordinary_routes(policy))
    if result.get('availability', {}).get('all_unavailable') and owned and not opts.get('no_assess'):
        from .quota import bind_preflight
        bind_preflight(directory, os.environ.get('WFC_JEV_WORKFLOW_STATE_DIR') or directory,
                       job_id, os.environ['WFC_JEV_JOB_RUN'], opts['role'], result['availability']['skipped'], now)
    return result


def _resolve_run(policy, opts, client_factory=None, clock=None):
    base_opts = {k: v for k, v in opts.items() if k != "assessment"}
    baseline = router.resolve(policy, base_opts, jev_mode="off")
    directory = opts.get("state_dir") or os.environ.get("WFC_JEV_STATE_DIR")
    cfg = settings(directory)
    mode, role = cfg["mode"], opts["role"]
    if mode == "off" or role not in ("brainstorm", "plan", "code") or baseline["never_downgrade"]:
        return baseline
    if opts.get("assessment"):
        return router.resolve(policy, opts, jev_mode=mode)
    scope = "code_model" if role == "code" else "model"
    if (scope not in cfg["scopes"]
            or os.environ.get("WFC_PROVIDER") or os.environ.get("WFC_MODEL")):
        return baseline
    brief_path = opts.get("task_brief") or os.environ.get("WFC_JEV_TASK_BRIEF")
    task = opts.get("task")
    if not directory or not brief_path or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", task or ""):
        return {**baseline, "jev": {"status": "fallback", "reason": "task brief/state identity unavailable"}}
    choices = eligible(policy, role, opts.get("complexity"), int(opts.get("fix_round") or 0))
    qualified = cfg.get("profiles", list(choices))
    if not isinstance(qualified, list) or any(p not in policy["jev_profiles"] for p in qualified):
        raise ValueError("unknown qualified profile")
    choices = {k: v for k, v in choices.items() if k in qualified}
    if not choices:
        return {**baseline, "jev": {"status": "fallback", "reason": "no qualified profile"}}
    brief = read_json(brief_path)
    if not isinstance(brief, dict) or brief.get("task_id") != task:
        raise ValueError("brief does not belong to this task")
    scope_hash = policy_hash(brief)
    suitability = {k: opts.get(k) for k in ("complexity", "risk", "area")}
    identity = policy_hash({"task": task, "stage": role, "scope": scope_hash,
                            "policy": policy_hash(policy), "mode": mode, "choices": sorted(choices),
                            "suitability": suitability})
    path = Path(directory) / "assessments" / (identity + ".json")
    now = (clock or time.time)()
    with Store(Path(directory) / "assessment-locks" / identity)._lock():
        cached = path.exists()
        if not cached and opts.get("no_assess"):
            return baseline
        miss = None if cached else ledger.negative(directory, identity, now)
        if miss:
            # Recent failure/abstention: keep the old route without another paid request.
            return {**baseline, "jev": {"status": "fallback", "reason": REASONS[miss["failure_class"]],
                                        "cache_hit": True, "request_id": miss["request_id"]}}
        if cached:
            record = read_json(path)
            if (record.get("scope_hash") != scope_hash or record.get("policy_hash") != policy_hash(policy)
                    or record.get("task_id") != task or record.get("stage") != role
                    or record.get("mode") != mode or record.get("profile_id") not in choices):
                raise ValueError("invalid cached assessment")
        else:
            request_id, response, failure, detail = uuid.uuid4().hex, {}, None, None
            try:
                client = client_factory() if client_factory else Client(model=os.environ.get("WFC_JEV_MODEL", "jev-latest"))
                response = client.choose({"task": brief, "stage": role, "complexity": opts.get("complexity"),
                                          "risk": opts.get("risk"), "area": opts.get("area")},
                                         {k: json.dumps(v, sort_keys=True) for k, v in choices.items()},
                                         "Assess this task's actual scope, novelty, dependencies and reasoning needs. "
                                         "Choose a sufficient permitted model; minimize accepted-work cost including rework. "
                                         "Do not always choose the cheapest model. Abstain if evidence is insufficient.")
                failure = None if response.get("choice") in choices else (
                    "abstain" if response.get("choice") == "ABSTAIN" else "invalid")
                if failure is None and _below_floor(response):
                    # S22-01, 17/12/2026: Jev sent a UI task to Sonnet at confidence 0.42, against the router's Flash.
                    failure, detail = "abstain", "low_confidence"
            except JevError as exc:
                failure, detail = "unavailable", str(exc)  # static client messages; never key or response content
            ledger.record_request(directory, "model_assessment", request_id, now, task_id=task, stage=role,
                                  scope_hash=scope_hash, mode=mode, choice=response.get("choice"),
                                  model=response.get("model"), usage=response.get("usage"),
                                  failure_class=failure, reason=detail, response=response or None)
            if failure:
                # A failure is cached only as a negative entry, never as a usable assessment.
                ledger.remember_negative(directory, identity, failure, request_id, now)
                return {**baseline, "jev": {"status": "fallback", "reason": REASONS[failure],
                                            "cache_hit": False, "request_id": request_id}}
            record = {"schema_version": 1, "task_id": task, "stage": role, "mode": mode,
                      "policy_hash": policy_hash(policy), "scope_hash": scope_hash,
                      "profile_id": response["choice"], "request_id": request_id,
                      "suitability": suitability}
            write_json(path, record)
    result = baseline
    if mode == "active":
        result = router.resolve(policy, {**opts, "assessment": str(path), "scope_hash": scope_hash}, jev_mode=mode)
    return {**result, "jev": {"status": mode, "cache_hit": cached, "assessment": str(path),
                              "profile_id": record["profile_id"], "request_id": record["request_id"]}}
