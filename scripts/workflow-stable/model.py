#!/usr/bin/env python3
"""Resolve the cook3 implementer settings from models.json and the run's inputs.

usage: model.py implement        -> prints: <model> <effort> <max_budget_usd> <timeout_s>
       model.py role <role>        -> prints the model an Agent of that role must use
       model.py tag "<description>" [subagent_type] -> prints the model an Agent call must use, or exits 2 with why
       model.py oc <haiku|sonnet|opus|orchestrator|planner> -> prints "<provider> <model>" of the OpenCode flows (models.json "opencode")
Inputs (env): COOK3_COMPLEXITY (low|medium|high, default medium), COOK3_RISK (R0..R3, default R1),
COOK3_FIX_ROUND (default 0); overrides COOK3_MODEL, COOK3_EFFORT, COOK3_BUDGET_USD (implement only);
COOK3_MODELS_FILE (tests). Exit 2 on a bad value: never silently picks fable or an unknown model.

Agent calls of a cook session (cook2 and cook3) are checked by .claude/hooks/guard.py with expected_agent_model():
the description starts with a role tag, [plan medium], [review R2], [risk], [spec], [implement high R3], [chore];
pinned agents (tenant-reviewer, zalo-reviewer, security-reviewer) need no tag and always run on their model.
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = ("sonnet", "opus")
EFFORTS = ("low", "medium", "high")


def die(msg):
    print("model.py: " + msg, file=sys.stderr)
    sys.exit(2)


def resolve(env, cfg):
    cx = env.get("COOK3_COMPLEXITY") or "medium"
    if cx not in ("low", "medium", "high"):
        die("COOK3_COMPLEXITY must be low|medium|high, got %r" % cx)
    risk = env.get("COOK3_RISK") or "R1"
    if risk not in ("R0", "R1", "R2", "R3"):
        die("COOK3_RISK must be R0..R3, got %r" % risk)
    try:
        fix = int(env.get("COOK3_FIX_ROUND") or "0")
    except ValueError:
        die("COOK3_FIX_ROUND must be a number")
    c = cfg["implement"]
    base = c["by_complexity"][cx]
    model, effort = base["model"], base["effort"]
    budget, timeout = float(base["max_budget_usd"]), int(base["timeout_s"])
    if int(risk[1]) >= int(c["opus_when_risk_at_least"][1]):
        model = "opus"
    if fix >= int(c["escalate_to_opus_from_fix_round"]):
        model = "opus"
    if fix >= 1:  # a fix is a smaller job than the first attempt: less budget, capped effort
        budget *= float(c["fix_budget_factor"])
        if EFFORTS.index(effort) > EFFORTS.index(c["fix_effort_cap"]):
            effort = c["fix_effort_cap"]
    model = env.get("COOK3_MODEL") or model
    if model not in MODELS:
        die("model must be sonnet|opus (fable is never used), got %r" % model)
    effort = env.get("COOK3_EFFORT") or effort
    if effort not in EFFORTS:
        die("effort must be low|medium|high, got %r" % effort)
    if env.get("COOK3_BUDGET_USD"):
        try:
            budget = float(env["COOK3_BUDGET_USD"])
        except ValueError:
            die("COOK3_BUDGET_USD must be a number")
    return model, effort, budget, timeout


ROLES = ("plan", "review", "risk", "spec", "implement", "chore")
TAG = re.compile(r"^\s*\[([a-z]+)((?:\s+[A-Za-z0-9]+)*)\s*\]")
TAG_HELP = ("mô tả Agent phải bắt đầu bằng thẻ vai trò: [plan low|medium|high], [review R0..R3], [risk], [spec], "
            "[implement low|medium|high R0..R3], [chore]; model lấy theo scripts/workflow-stable/models.json")


def load(path=None):
    with open(path or os.environ.get("COOK3_MODELS_FILE") or os.path.join(HERE, "models.json")) as f:
        return json.load(f)


def role_model(cfg, role, complexity=None, risk=None):
    """The model an Agent of <role> must use. ValueError with the reason when an input is missing or wrong."""
    r = cfg["roles"]
    if role == "plan":
        if complexity not in ("low", "medium", "high"):
            raise ValueError("[plan …] cần độ phức tạp low|medium|high (cook2 §6.1), ví dụ [plan medium]")
        return r["plan"][complexity]
    if role == "review":
        if risk not in ("R0", "R1", "R2", "R3"):
            raise ValueError("[review …] cần mức rủi ro của PR, ví dụ [review R2] (needs-owner tính là R3)")
        return r["review"][risk]
    if role == "implement":
        if complexity not in ("low", "medium", "high") or risk not in ("R0", "R1", "R2", "R3"):
            raise ValueError("[implement …] cần độ phức tạp và mức rủi ro của phase, ví dụ [implement medium R1] "
                             "(needs-owner tính là R3)")
        c = cfg["implement"]
        m = c["by_complexity"][complexity]["model"]
        if risk and int(risk[1]) >= int(c["opus_when_risk_at_least"][1]):
            m = "opus"
        return m
    if role in ("risk", "spec", "chore"):
        return r[role]
    raise ValueError("vai trò lạ %r; %s" % (role, TAG_HELP))


def parse_tag(description):
    m = TAG.match(description or "")
    if not m:
        raise ValueError(TAG_HELP)
    role, extra = m.group(1), m.group(2).split()
    if role not in ROLES:
        raise ValueError("vai trò lạ %r; %s" % (role, TAG_HELP))
    cx = next((t for t in extra if t in ("low", "medium", "high")), None)
    risk = next((t.upper() for t in extra if re.match(r"^[Rr][0-3]$", t)), None)
    return role, cx, risk


def expected_agent_model(cfg, subagent_type, description, state_complexity=None):
    """(model, None) for an allowed Agent call shape, or (None, reason). model None means: omit it (pinned agent)."""
    pinned = {k: v for k, v in cfg.get("pinned_agents", {}).items() if not k.startswith("_")}
    if subagent_type in pinned:
        return pinned[subagent_type], None
    if subagent_type == "fork":
        return None, "phiên cook không fork (bản sao kế thừa model của phiên): giao agent mới có brief tự đủ ý và model theo vai trò"
    try:
        role, cx, risk = parse_tag(description)
        if role in ("plan", "implement") and state_complexity in ("low", "medium", "high") and cx != state_complexity:
            return None, ("thẻ ghi độ phức tạp %s nhưng state.json ghi %s: ghi đúng complexity vào state.json trước khi giao agent"
                          % (cx, state_complexity))
        return role_model(cfg, role, cx, risk), None
    except ValueError as e:
        return None, str(e)


def oc_model(cfg, tier):
    """(provider, model) of the OpenCode flows for a Claude tier (or the role "orchestrator"/"planner"). ValueError when unknown."""
    c = cfg.get("opencode") or {}
    if tier in ("orchestrator", "planner"):
        tier = c.get(tier) or ("sonnet" if tier == "orchestrator" else "opus")
    m = (c.get("by_tier") or {}).get(tier)
    p = c.get("provider")
    if not m or not p:
        raise ValueError("models.json opencode: no model for tier %r" % tier)
    for v in (p, m):
        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", v):
            raise ValueError("models.json opencode: %r is not a provider/model id" % v)
    return p, m


def main():
    args = sys.argv[1:]
    cfg = load()
    if args == ["implement"]:
        model, effort, budget, timeout = resolve(os.environ, cfg)
        print(model, effort, "%g" % budget, timeout)
    elif len(args) == 2 and args[0] == "role":
        try:
            print(role_model(cfg, args[1], os.environ.get("COOK3_COMPLEXITY"), os.environ.get("COOK3_RISK")))
        except ValueError as e:
            die(str(e))
    elif len(args) in (2, 3) and args[0] == "tag":
        m, err = expected_agent_model(cfg, args[2] if len(args) == 3 else "general-purpose", args[1])
        if err:
            die(err)
        print(m)
    elif len(args) == 2 and args[0] == "oc":
        try:
            print(*oc_model(cfg, args[1]))
        except ValueError as e:
            die(str(e))
    else:
        die("usage: model.py implement | role <role> | tag \"<description>\" [subagent_type] | oc <tier>")


if __name__ == "__main__":
    main()
