"""Durable workflow orchestration; model output names actions, never commands."""
import copy
import time
import uuid

from .client import Client, JevError
from .manifest import SHA, jobs, validate
from .routing import policy_hash
from .state import Conflict, Store


class Controller:
    def __init__(self, root, directory, client=None):
        self.root, self.directory = root, directory
        self.client = client or Client()
        self.store = Store(directory)

    def register(self, manifest):
        m = validate(self.root, manifest)
        with self.store._lock():
            state = self.store._read()
            if "manifest" in state:
                if state["manifest_hash"] != policy_hash(m):
                    raise Conflict("workflow exists; submit a versioned plan patch")
                return self._view(state)
            state.update(manifest=m, manifest_hash=policy_hash(m), jobs=jobs(m), receipts={},
                         status="running", coordinator_wakes=0, case=None, delegated=True)
            self.store._write(state)
            return self._view(state)

    def _view(self, state):
        if "manifest" not in state:
            return {**state, "status": "unregistered", "ready": []}
        ready = []
        for name, job in state["jobs"].items():
            if job["status"] == "pending" and all(state["jobs"][d]["status"] in ("done", "skipped") for d in job["depends"]):
                ready.append(name)
        return {**copy.deepcopy(state), "ready": ready}

    def read(self):
        with self.store._lock(False):
            return self._view(self.store._read())

    def _case(self, state, reason, evidence=None):
        if state.get("case") and not state["case"].get("resolved"):
            return
        state["case"] = {"id": uuid.uuid4().hex, "reason": reason, "evidence": evidence or {},
                         "plan_revision": state["manifest"]["plan_revision"], "delivered": False}
        state["status"] = "needs_task_decision" if state["manifest"]["kind"] == "task" else "needs_leader_decision"

    def choose(self):
        with self.store._lock():
            state = self.store._read()
            if "manifest" not in state:
                return {"status": "unregistered"}
            if state.get("case") and not state["case"].get("resolved"):
                if not state["case"]["delivered"]:
                    state["case"]["delivered"] = True
                    state["coordinator_wakes"] += 1
                    self.store._write(state)
                return {"status": state["status"], "case_id": state["case"]["id"], "case": state["case"]}
            m = state["manifest"]
            if m["kind"] == "task" and not m["execution_authorized"]:
                return {"status": "planning_barrier", "manifest_hash": state["manifest_hash"]}
            if any(j["status"] in ("starting", "running") for j in state["jobs"].values()):
                return {"status": "running"}
            view = self._view(state)
            ready = view["ready"]
            if not ready:
                if all(j["status"] in ("done", "skipped") for j in state["jobs"].values()):
                    return {"status": "done"}
                return {"status": "waiting"}
            if m["kind"] == "sprint":
                checks = [j for j in state["jobs"].values() if j["kind"] == "plan_check"]
                # Plan all commissioned tasks before opening execution lanes.
                ready = [n for n in ready if state["jobs"][n]["kind"] not in ("spawn", "sprint_gate")]
                if not ready and all(j["status"] == "done" for j in checks):
                    if not m["execution_authorized"]:
                        return {"status": "planning_barrier", "manifest_hash": state["manifest_hash"]}
                    ready = [n for n in view["ready"] if state["jobs"][n]["kind"] in ("spawn", "sprint_gate")]
            revision = state["revision"]
            options = {n: "Run approved %s job for %s; dependencies and hard conditions passed" %
                       (state["jobs"][n]["kind"], state["jobs"][n].get("phase", state["jobs"][n].get("task", m["target"]))) for n in ready}
        if not options:
            return {"status": "waiting"}
        try:
            decision = self.client.choose({"target": m["target"], "plan_revision": m["plan_revision"],
                                            "ready_jobs": list(options),
                                            "completed": [n for n, j in state["jobs"].items() if j["status"] in ("done", "skipped")]},
                                          options, "Choose the next permitted workflow job. Prefer progress on the approved plan. "
                                          "Do not invent work, skip required checks or reinterpret business requirements.")
        except JevError:
            decision = {"source": "fallback", "choice": "ABSTAIN", "usage": None}
        with self.store._lock():
            state = self.store._read()
            if state["revision"] != revision:
                return {"status": "changed"}
            if decision["choice"] not in options:
                self._case(state, "Jev abstained or returned an invalid workflow action", decision)
                self.store._write(state)
                return {"status": "changed"}
            job = state["jobs"][decision["choice"]]
            run_id = uuid.uuid4().hex
            job.update(status="starting", run_id=run_id, attempts=job["attempts"] + 1,
                       decision=decision, started_at=time.time())
            self.store._write(state)
            return {"status": "launch", "job_id": job["id"], "run_id": run_id, "decision": decision}

    def complete(self, job_id, run_id, receipt):
        with self.store._lock():
            state = self.store._read()
            job = state.get("jobs", {}).get(job_id)
            if not job or job.get("run_id") != run_id:
                raise Conflict("stale/unknown job run")
            if run_id in state["receipts"]:
                if state["receipts"][run_id] != receipt:
                    raise Conflict("run receipt was reused with different facts")
                return self._view(state)
            state["receipts"][run_id] = copy.deepcopy(receipt)
            error = self._validate_receipt(state, job, receipt)
            if error:
                job.update(status="needs_decision", receipt=receipt)
                self._case(state, error, {"job_id": job_id, "receipt": receipt})
            else:
                job.update(status="done", receipt=receipt)
                if job["kind"] == "ship":
                    risk = int(receipt["risk"][1])
                    for kind, threshold in (("risk", 2), ("security", 3)):
                        if risk < threshold:
                            state["jobs"][job["phase"] + ":" + kind]["status"] = "skipped"
                if job["kind"] in ("task_gate", "sprint_gate"):
                    state["status"] = "done"
            self.store._write(state)
            return self._view(state)

    def _validate_receipt(self, state, job, receipt):
        if receipt.get("outcome") != "success":
            return receipt.get("reason", "job failed or needs a semantic decision")
        kind = job["kind"]
        phase = next((p for p in state["manifest"].get("phases", []) if p["id"] == job.get("phase")), None)
        if kind == "write":
            if not SHA.fullmatch(receipt.get("head_sha", "")) or receipt.get("verified_light") is not True:
                return "writer did not supply verification evidence"
        elif kind == "ship":
            if (type(receipt.get("pr")) is not int or receipt["pr"] <= 0
                    or not SHA.fullmatch(receipt.get("head_sha", ""))
                    or receipt.get("risk") not in ("R0", "R1", "R2", "R3")
                    or not isinstance(receipt.get("changed_files"), list)):
                return "PR/risk/head evidence is missing"
        elif kind in ("spec", "review", "risk", "security", "finish"):
            shipped = state["jobs"][job["phase"] + ":ship"].get("receipt", {})
            if receipt.get("reviewed_sha") != shipped.get("head_sha"):
                return "review or merge used a stale SHA"
            if kind == "finish":
                if receipt.get("merged") is not True:
                    return "merge not confirmed by the existing gate/helper"
            elif kind == "risk":
                if receipt.get("decision") != "approve":
                    return "risk assessment does not authorize merge"
            else:
                if receipt.get("verdict") != "clean" or receipt.get("findings") != []:
                    return "findings require verification/decision on real code"
                if not set(shipped["changed_files"]) <= set(receipt.get("files_checked", [])):
                    return "review did not cover actual changed files"
                if kind == "spec" and not set(phase["acceptance"]) <= set(receipt.get("checked_acceptance", [])):
                    return "spec check did not cover approved acceptance criteria"
                if kind == "security" and not receipt.get("review_markdown", "").startswith("[security-review " + shipped["head_sha"][:7] + "]"):
                    return "security review lacks the required exact-SHA header"
        elif kind in ("task_gate", "sprint_gate") and receipt.get("gate_passed") is not True:
            return "gate outcome not confirmed"
        return None

    def authorize(self, plan_hash):
        with self.store._lock():
            state = self.store._read()
            if state["manifest_hash"] != plan_hash:
                raise Conflict("authorization is for a different plan")
            state["manifest"]["execution_authorized"] = True
            state["manifest_hash"] = policy_hash(state["manifest"])
            self.store._write(state)
            return self._view(state)

    def patch(self, expected_revision, manifest):
        m = validate(self.root, manifest)
        with self.store._lock():
            state = self.store._read()
            old = state["manifest"]
            if state["revision"] != expected_revision:
                raise Conflict("stale plan patch")
            if (m["target"] != old["target"] or m["kind"] != old["kind"]
                    or m["requirements_hash"] != old["requirements_hash"]
                    or m["plan_revision"] != old["plan_revision"] + 1):
                raise Conflict("patch changed identity/requirements or revision")
            if any(j["status"] in ("starting", "running") for j in state["jobs"].values()):
                raise Conflict("cannot rewrite a plan under an active job")
            approved_paths = {p for phase in old.get("phases", []) for p in phase["allowed_paths"]}
            if any(p not in approved_paths for phase in m.get("phases", []) for p in phase["allowed_paths"]):
                raise Conflict("scope expansion needs a leader decision")
            revised = jobs(m)
            for phase in old.get("phases", []):
                replacement = next((p for p in m["phases"] if p["id"] == phase["id"]), None)
                finished = state["jobs"][phase["id"] + ":finish"]["status"] == "done"
                if finished and replacement != phase:
                    raise Conflict("completed phase history is immutable")
                if replacement == phase:
                    for name, record in state["jobs"].items():
                        if record.get("phase") == phase["id"]:
                            revised[name] = record
                else:
                    for name, record in revised.items():
                        if record.get("phase") == phase["id"]:
                            record["attempts"] = state["jobs"].get(name, {}).get("attempts", 0)
            state.update(manifest=m, manifest_hash=policy_hash(m), jobs=revised, status="running", case=None)
            self.store._write(state)
            return self._view(state)
