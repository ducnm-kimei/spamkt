#!/usr/bin/env python3
"""Deterministic model router of the wfcoc flow (owner 12/12/2026).

A cheap OpenCode/DeepSeek-Flash coordinator dispatches each role; this router decides, from
scripts/wfcoc/policy.json, which backend and model run that role and the cross-provider fallback order:
  claude      -> `claude -p` (Claude Code, models.json tiers)
  opencode-go -> `scripts/workflow-stable/opencode.sh` (the owner's OpenCode Go login: DeepSeek Flash, GLM 5.3)

usage:
  router.py resolve --role ROLE [--complexity low|medium|high] [--risk R0..R3]
                    [--area ui|logic|unknown] [--fix-round N]        -> one JSON line
  router.py order   <same options>                                  -> "provider backend model" per line
  router.py area    --paths <path>...                               -> ui | logic

roles: orchestrate | brainstorm | plan | code | review | review_pinned.
- orchestrate                                DeepSeek Flash (OpenCode), Claude Sonnet fallback (Flash and GLM share one quota).
- brainstorm/plan   need --complexity        Sonnet (Opus for a high brainstorm), SOL then GLM fallback.
                    Plan at low/medium complexity uses effort=low when --risk is in plan_low_effort_max_risk
                    (R0-R2 by default); R3 or a missing risk keeps the complexity effort (medium).
- code              need --complexity, --area [--risk]; UI always DeepSeek Flash regardless of complexity; low/medium
                    logic DeepSeek Flash, high logic Sonnet; from WFC code_escalate_opus_from_fix_round (2) -> Opus,
                    no fallback (owner 12/12/2026: Opus only after 2 fix rounds; code_risk_opus_at is null = no R3 rule).
- review            need --risk              Sonnet for R0-R3 (R3: Opus, then SOL, then GLM); pinned reviewers always Opus, never downgraded.

Overrides (owner only): WFC_PROVIDER, WFC_MODEL, WFC_EFFORT, WFC_BUDGET_USD, WFC_TIMEOUT pin the primary run and drop
the fallbacks. WFC_POLICY_FILE points at another policy (tests). Exit 2 on any bad input: never silently picks
an unknown model or `fable`.
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # explicit trusted siblings when real gates export PYTHONSAFEPATH=1
COMPLEXITIES = ("low", "medium", "high")
RISKS = ("R0", "R1", "R2", "R3")
EFFORTS = ("low", "medium", "high")
ROLES = ("orchestrate", "brainstorm", "plan", "code", "review", "review_pinned")
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def die(msg):
    print("router.py: " + msg, file=sys.stderr)
    sys.exit(2)


def load(path=None):
    with open(path or os.environ.get("WFC_POLICY_FILE") or os.path.join(HERE, "policy.json")) as f:
        return json.load(f)


def parse(argv):
    opts = {"paths": []}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--paths":
            opts["paths"] = argv[i + 1:]
            break
        if not a.startswith("--") or i + 1 >= len(argv):
            die("bad option %r" % a)
        opts[a[2:].replace("-", "_")] = argv[i + 1]
        i += 2
    return opts


def budget_for(cfg, provider, complexity, fix_round, effort_cap=None):
    """effort, max_budget_usd, timeout_s for one run of a provider at a Claude complexity."""
    if provider != "claude":
        b = cfg["budgets"]["opencode"]
        return None, None, int(b["timeout_s"])
    b = dict(cfg["budgets"]["claude"][complexity])
    if fix_round >= 1:
        b["max_budget_usd"] = b["max_budget_usd"] * float(cfg["budgets"]["fix_budget_factor"])
        cap = cfg["budgets"]["fix_effort_cap"]
        if EFFORTS.index(b["effort"]) > EFFORTS.index(cap):
            b["effort"] = cap
    if effort_cap is not None and effort_cap in EFFORTS and EFFORTS.index(b["effort"]) > EFFORTS.index(effort_cap):
        b["effort"] = effort_cap
    return b["effort"], b["max_budget_usd"], int(b["timeout_s"])


def descriptor(cfg, provider, model, complexity, fix_round, effort_cap=None):
    if provider not in cfg["providers"]:
        die("unknown provider %r (policy providers: %s)" % (provider, ", ".join(sorted(cfg["providers"]))))
    if not MODEL_RE.match(model or ""):
        die("bad model id %r" % model)
    if model == "fable":
        die("fable is never used")
    effort, budget, timeout = budget_for(cfg, provider, complexity, fix_round, effort_cap)
    return {
        "provider": provider,
        "backend": cfg["providers"][provider],
        "model": model,
        "effort": effort,
        "max_budget_usd": budget,
        "timeout_s": timeout,
    }


def budget_complexity(role, opts):
    cx = opts.get("complexity")
    if role in ("brainstorm", "plan", "code"):
        return cx
    if role == "review":
        return {"R0": "low", "R1": "medium", "R2": "medium", "R3": "high"}[opts["risk"]]
    if role == "review_pinned":
        return "high"
    return cx or "medium"


def resolve(cfg, opts, jev_mode=None):
    role = opts.get("role")
    if role not in ROLES:
        die("--role must be one of %s, got %r" % ("|".join(ROLES), role))
    cx = opts.get("complexity")
    risk = opts.get("risk")
    try:
        fix = int(opts.get("fix_round") or "0")
    except ValueError:
        die("--fix-round must be a number")
    if fix < 0:
        die("--fix-round must be >= 0")

    if role in ("brainstorm", "plan", "code") and cx not in COMPLEXITIES:
        die("--role %s needs --complexity low|medium|high" % role)
    if role == "review" and risk not in RISKS:
        die("--role review needs --risk R0..R3")
    if cx is not None and cx not in COMPLEXITIES:
        die("--complexity must be low|medium|high, got %r" % cx)
    if risk is not None and risk not in RISKS:
        die("--risk must be R0..R3, got %r" % risk)

    if role in ("orchestrate", "review_pinned"):
        entry = cfg["roles"][role]
        key = role
    elif role == "review":
        entry = cfg["roles"]["review"][risk]
        key = risk
    else:
        area = "ui" if role == "code" and opts.get("area") == "ui" else cx
        entry = cfg["roles"][role][area]
        key = area

    bc = budget_complexity(role, opts)
    effort_cap = None
    if role == "plan" and cx in ("low", "medium"):
        low_risk = cfg.get("plan_low_effort_max_risk", ["R0", "R1", "R2"])
        if risk in low_risk:
            effort_cap = "low"
    default = entry["default"]
    fallbacks = list(entry.get("fallback") or [])
    never_downgrade = bool(entry.get("never_downgrade"))
    escalated = False

    if role == "code" and fix >= int(cfg["code_escalate_opus_from_fix_round"]):
        default = ["claude", "opus"]
        fallbacks = []
        never_downgrade = True
        escalated = True
        bc = "high"
    risk_opus_at = cfg.get("code_risk_opus_at")
    if role == "code" and risk_opus_at and risk is not None and int(risk[1]) >= int(risk_opus_at[1]):
        default = ["claude", "opus"]
        fallbacks = []
        never_downgrade = True
        escalated = True
        bc = "high"

    primary = descriptor(cfg, default[0], default[1], bc, fix, effort_cap)
    fallbacks = [descriptor(cfg, p, m, bc, fix, effort_cap) for p, m in fallbacks]

    op = os.environ.get("WFC_PROVIDER")
    om = os.environ.get("WFC_MODEL")
    if op or om:
        provider = op or primary["provider"]
        model = om or primary["model"]
        primary = descriptor(cfg, provider, model, bc, fix, effort_cap)
        fallbacks = []

    if os.environ.get("WFC_EFFORT"):
        if os.environ["WFC_EFFORT"] not in EFFORTS:
            die("WFC_EFFORT must be low|medium|high")
        primary["effort"] = os.environ["WFC_EFFORT"]
    if os.environ.get("WFC_BUDGET_USD"):
        try:
            primary["max_budget_usd"] = float(os.environ["WFC_BUDGET_USD"])
        except ValueError:
            die("WFC_BUDGET_USD must be a number")
    if os.environ.get("WFC_TIMEOUT"):
        try:
            primary["timeout_s"] = int(os.environ["WFC_TIMEOUT"])
        except ValueError:
            die("WFC_TIMEOUT must be a number of seconds")

    out = {"role": role, "key": key, "escalated": escalated, "never_downgrade": never_downgrade,
           "fallback": fallbacks}
    out.update(primary)
    if role == "code" and out["model"] == "haiku":
        die("Haiku is not permitted to write code")
    try:
        from jev.routing import selected
        selection = selected(cfg, opts, out, jev_mode)
        if selection:
            profile_id, profile = selection
            out.update(descriptor(cfg, profile["provider"], profile["model"], bc, fix, effort_cap))
            for name, field in (("WFC_EFFORT", "effort"), ("WFC_BUDGET_USD", "max_budget_usd"), ("WFC_TIMEOUT", "timeout_s")):
                if os.environ.get(name):
                    out[field] = primary[field]
            out["fallback"] = [descriptor(cfg, p, m, bc, fix, effort_cap) for p, m in profile.get("fallback", [])]
            out["assessment_profile"] = profile_id
    except (OSError, ValueError, TypeError, KeyError) as exc:
        die("invalid Jev assessment: %s" % exc)
    # An invocation cap applies to every candidate, including a Jev-selected
    # profile's fallback, not just the first provider that happens to run.
    for fallback in out["fallback"]:
        for name, field in (("WFC_EFFORT", "effort"), ("WFC_BUDGET_USD", "max_budget_usd"), ("WFC_TIMEOUT", "timeout_s")):
            if os.environ.get(name):
                fallback[field] = primary[field]
    return out


def area_of(cfg, paths):
    globs = cfg["area_globs"]
    logic = any(matches(p, g) for p in paths for g in globs["logic"])
    if logic:
        return "logic"
    ui = any(matches(p, g) for p in paths for g in globs["ui"])
    return "ui" if ui else "logic"   # unknown is treated as logic: never pick a cheaper model by accident


def matches(path, glob):
    path = path.replace(os.sep, "/")
    if glob.startswith("."):
        return path.endswith(glob)
    if "/" in glob:
        g = glob.rstrip("/")
        return path == g or path.startswith(g + "/")
    return glob in path


def main():
    if len(sys.argv) < 2:
        die("usage: router.py resolve|order|area …")
    cmd, argv = sys.argv[1], sys.argv[2:]
    cfg = load()
    opts = parse(argv)
    if cmd == "area":
        if not opts["paths"]:
            die("area needs --paths <path>...")
        print(area_of(cfg, opts["paths"]))
        return
    if cmd not in ("resolve", "order"):
        die("unknown command %r" % cmd)
    out = resolve(cfg, opts)
    if cmd == "resolve":
        print(json.dumps(out, ensure_ascii=False))
        return
    print(out["provider"], out["backend"], out["model"])
    for f in out["fallback"]:
        print(f["provider"], f["backend"], f["model"])


if __name__ == "__main__":
    main()
