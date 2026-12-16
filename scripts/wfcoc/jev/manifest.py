"""Approved job descriptions, never model-provided shell/environment fragments."""
import copy
from pathlib import Path
import re

from .context import reference

ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}")
SHA = re.compile(r"[0-9a-f]{40}")
HASH = re.compile(r"[0-9a-f]{64}")
EXTERNAL = {"task_done"}  # completed only by the spawned lane's own gate, never by a model action


def relative(value):
    if (not isinstance(value, str) or not value or Path(value).is_absolute()
            or ".." in Path(value).parts or any(c in value for c in "\x00\n\r")):
        raise ValueError("unsafe relative workflow path")
    # Footprints/scopes are compared as strings, so only one spelling per path is accepted:
    # no ".", leading "./", repeated "/" or "." segments (a trailing "/" marks a directory).
    parts = value[:-1].split("/") if value.endswith("/") else value.split("/")
    if any(part in ("", ".") for part in parts):
        raise ValueError("workflow path must be canonical (no '.', './', '//' or '/./'): %r" % value)
    return value


def in_scope(path, allowed):
    """Exact approved path, or below an approved directory prefix ending with '/'."""
    try:
        relative(path)
    except ValueError:
        return False
    return any(path == a or (a.endswith("/") and path.startswith(a)) for a in allowed)


def overlaps(a, b):
    """Conservative footprint overlap: equal, or one is a directory prefix of the other."""
    a, b = a.rstrip("/"), b.rstrip("/")
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def validate(root, source):
    m = copy.deepcopy(source)
    allowed = {"schema_version", "kind", "target", "plan_revision", "execution_authorized",
               "semantic_approval", "requirements_hash", "phases", "brief", "merge_mode", "tasks",
               "max_lanes"}
    if not isinstance(m, dict) or set(m) - allowed:
        raise ValueError("unknown workflow control fields")
    if (m.get("schema_version") != 1 or m.get("kind") not in ("task", "sprint")
            or not ID.fullmatch(m.get("target", "")) or type(m.get("plan_revision")) is not int
            or m["plan_revision"] < 1 or type(m.get("execution_authorized")) is not bool
            or not m.get("semantic_approval") or not HASH.fullmatch(m.get("requirements_hash", ""))):
        raise ValueError("workflow needs an approved versioned task contract")
    if m.get("merge_mode", "auto") not in ("auto", "owner"):
        raise ValueError("invalid inherited merge mode")
    if "max_lanes" in m and (m["kind"] != "sprint" or type(m["max_lanes"]) is not int
                             or not 1 <= m["max_lanes"] <= 3):
        raise ValueError("max_lanes is a sprint-only integer 1..3")
    if m["kind"] == "sprint":
        return validate_sprint(root, m)
    if not isinstance(m.get("phases"), list) or not m["phases"]:
        raise ValueError("task must contain phases")
    ids = set()
    keys = {"id", "branch", "base", "prompt", "inputs", "allowed_paths", "acceptance", "title",
            "complexity", "risk", "depends", "summary", "red"}
    for phase in m["phases"]:
        if not isinstance(phase, dict) or set(phase) - keys:
            raise ValueError("unknown phase fields; commands/env are not permitted")
        if (not ID.fullmatch(phase.get("id", "")) or phase["id"] in ids
                or not phase["id"].startswith(m["target"])):
            raise ValueError("invalid/duplicate phase identity")
        branch = phase.get("branch", "")
        if not re.fullmatch(r"cook2/[A-Za-z0-9][A-Za-z0-9._/-]*", branch) or ".." in branch:
            raise ValueError("invalid phase branch")
        base = phase.get("base", "origin/dev")
        if not re.fullmatch(r"origin/[A-Za-z0-9][A-Za-z0-9._/-]*|[0-9a-f]{40}", base) or ".." in base:
            raise ValueError("phase base must be a remote ref or pinned SHA")
        reference(root, phase.get("prompt", {}))
        if (phase.get("complexity") not in ("low", "medium", "high")
                or phase.get("risk") not in ("R0", "R1", "R2", "R3")
                or not isinstance(phase.get("title"), str) or not phase["title"].strip()
                or not phase.get("acceptance") or not all(isinstance(a, str) and a for a in phase["acceptance"])
                or not phase.get("allowed_paths")):
            raise ValueError("phase must state scope, acceptance and model-policy facts")
        for path in phase["allowed_paths"]:
            relative(path)
        if "red" in phase:
            from . import red  # lazy: red imports this module
            phase["red"] = red.validate_spec(phase["red"], phase["allowed_paths"])
        if not set(phase.get("depends", [])) <= ids:
            raise ValueError("phase dependencies must precede the phase")
        for ref in phase.get("inputs", []):
            relative(ref.get("path"))
            if not ref.get("name") or not HASH.fullmatch(ref.get("sha256", "")):
                raise ValueError("named inputs require approved artifact hashes")
        ids.add(phase["id"])
    return m


def validate_sprint(root, m):
    tasks = m.get("tasks")
    if not isinstance(tasks, list) or not tasks:
        raise ValueError("sprint must commission planning tasks")
    ids = {t.get("id") for t in tasks}
    if len(ids) != len(tasks):
        raise ValueError("duplicate task identity")
    for task in tasks:
        if (set(task) - {"id", "depends", "brief", "complexity", "risk", "footprint", "red_checkpoint"}
                or not ID.fullmatch(task.get("id", ""))
                or not task["id"].startswith(m["target"] + "-")
                or not set(task.get("depends", [])) <= ids or task["id"] in task.get("depends", [])):
            raise ValueError("invalid sprint task graph")
        reference(root, task.get("brief", {}))
        if task.get("complexity") not in ("low", "medium", "high") or task.get("risk") not in ("R0", "R1", "R2", "R3"):
            raise ValueError("planning policy facts are required")
        if "red_checkpoint" in task and type(task["red_checkpoint"]) is not bool:
            raise ValueError("red_checkpoint is a boolean commission flag")
        if not isinstance(task.get("footprint", []), list):
            raise ValueError("task footprint must be a list of paths")
        for path in task.get("footprint", []):
            relative(path)
    pending, done = list(tasks), set()
    while pending:
        ready = [t for t in pending if set(t.get("depends", [])) <= done]
        if not ready:
            raise ValueError("cyclic sprint dependencies")
        done.update(t["id"] for t in ready)
        pending = [t for t in pending if t not in ready]
    return m


def jobs(m):
    result = {}

    def add(name, kind, depends, **metadata):
        result[name] = {"id": name, "kind": kind, "depends": depends, "status": "pending", "attempts": 0, **metadata}

    if m["kind"] == "sprint":
        for task in m["tasks"]:
            t = task["id"]
            add(t + ":brainstorm", "brainstorm", [], task=t)
            add(t + ":plan", "plan", [t + ":brainstorm"], task=t)
            add(t + ":plan_check", "plan_check", [t + ":plan"], task=t)
            add(t + ":spawn", "spawn", [t + ":plan_check"] + [d + ":task_done" for d in task.get("depends", [])],
                task=t)
            add(t + ":task_done", "task_done", [t + ":spawn"], task=t)
        add(m["target"] + ":sprint_gate", "sprint_gate", [t["id"] + ":task_done" for t in m["tasks"]])
        return result
    previous = []
    for p in m["phases"]:
        code = p["id"]
        deps = [d + ":finish" for d in p.get("depends", [])] or previous
        if "red" in p:
            # Opt-in RED checkpoint: a test-only stage, the controller's own Docker run of the declared tests, and only
            # then the implementation. A phase without `red` keeps exactly the legacy graph below.
            add(code + ":red_write", "red_write", deps, phase=code)
            add(code + ":red_check", "red_check", [code + ":red_write"], phase=code)
            deps = [code + ":red_check"]
        add(code + ":write", "write", deps, phase=code)
        add(code + ":ship", "ship", [code + ":write"], phase=code)
        for kind in ("spec", "review", "risk", "security"):
            add(code + ":" + kind, kind, [code + ":ship"], phase=code)
        add(code + ":finish", "finish", [code + ":" + k for k in ("spec", "review", "risk", "security")], phase=code)
        previous = [code + ":finish"]
    add(m["target"] + ":task_gate", "task_gate", [p["id"] + ":finish" for p in m["phases"]])
    return result
