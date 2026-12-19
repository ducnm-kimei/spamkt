"""Validate recorded task assessment against the trusted wfcoc role policy."""
import hashlib
import json
import os
from pathlib import Path


def policy_hash(policy):
    return hashlib.sha256(json.dumps(policy, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def eligible(policy, role, complexity, fix_round=0):
    if role not in ("brainstorm", "plan", "code"):
        return {}
    result = {}
    for name, profile in policy.get("jev_profiles", {}).items():
        if (not profile.get("enabled") or profile.get("reserve_only") or profile.get("fallback_only") or profile.get("rescue_only")
                or role not in profile["roles"]):
            continue
        if role == "code" and profile["model"] == "haiku":
            continue
        # Owner 19/12/2026: brainstorm never offers Opus; high brainstorm downgrades to Sonnet (Haiku stays
        # eligible for narrow routine work). Opus remains for the 2nd code fix round and pinned/R3 reviews.
        if role == "brainstorm" and name == "claude_opus55":
            continue
        if role == "code" and fix_round >= int(policy["code_escalate_opus_from_fix_round"]) and name != "claude_opus55":
            continue
        result[name] = profile
    return result


def selected(policy, opts, baseline, mode=None):
    mode = mode if mode is not None else os.environ.get("WFC_JEV_MODE", "off")
    if mode not in ("off", "shadow", "active"):
        raise ValueError("WFC_JEV_MODE must be off|shadow|active")
    path = opts.get("assessment")
    if (mode != "active" or not path or baseline["never_downgrade"]
            or opts["role"] not in ("brainstorm", "plan", "code")
            or os.environ.get("WFC_MODEL") or os.environ.get("WFC_PROVIDER")):
        return None
    file = Path(path)
    if file.is_symlink() or file.stat().st_size > 65536:
        raise ValueError("unsafe task assessment artifact")
    record = json.loads(file.read_text())
    if (record.get("schema_version") != 1 or record.get("mode") != "active"
            or not opts.get("task") or record.get("task_id") != opts["task"]
            or not opts.get("scope_hash") or record.get("scope_hash") != opts["scope_hash"]
            or record.get("suitability") != {k: opts.get(k) for k in ("complexity", "risk", "area")}
            or record.get("stage") != opts["role"] or record.get("policy_hash") != policy_hash(policy)):
        raise ValueError("task assessment identity, stage, mode or policy is stale")
    choices = eligible(policy, opts["role"], opts.get("complexity"), int(opts.get("fix_round") or 0))
    profile = choices.get(record.get("profile_id"))
    if profile is None:
        raise ValueError("profile is not an eligible route for this stage")
    return record["profile_id"], profile


def ordinary_routes(policy):
    """(provider, model) of every ordinary route the policy itself names: enabled non-reserve Jev profiles plus the static role
    defaults and fallbacks. A disabled or reserve-only profile is never in this set, so an availability skip cannot reach it."""
    routes = {(p["provider"], p["model"]) for p in policy.get("jev_profiles", {}).values()
              if p.get("enabled") and not p.get("reserve_only") and not p.get("rescue_only")}
    for role in policy.get("roles", {}).values():
        for entry in ([role] if "default" in role else list(role.values())):
            routes.add(tuple(entry["default"]))
            routes.update(tuple(f) for f in entry.get("fallback", []))
    return routes
