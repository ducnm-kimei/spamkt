"""Durable workflow orchestration; model output names actions, never commands."""
import copy
import time
import uuid
from pathlib import Path

from . import ledger, red
from .client import Client, JevError
from .manifest import EXTERNAL, HASH, SHA, in_scope, jobs, overlaps, validate
from .routing import policy_hash
from .state import Conflict, Store


class Controller:
    def __init__(self, root, directory, client=None, clock=None):
        self.root, self.directory, self.clock = Path(root).resolve(), Path(directory), clock or time.time
        self.client = client or Client()
        self.store = Store(directory)

    def register(self, manifest, parent_origin=None):
        m = validate(self.root, manifest)
        with self.store._lock():
            state = self.store._read()
            if "manifest" in state:
                digest = policy_hash(m)
                # A retried commissioning call stays idempotent after authorization flipped the flag;
                # any other material difference still needs a versioned plan patch.
                unchanged = policy_hash({**state["manifest"], "execution_authorized": m["execution_authorized"]})
                if digest != state["manifest_hash"] and not (
                        digest == state.get("registration_hash") and digest == unchanged):
                    raise Conflict("workflow exists; submit a versioned plan patch")
                return self._view(state)
            state.update(manifest=m, manifest_hash=policy_hash(m), registration_hash=policy_hash(m),
                         authorization=None, jobs=jobs(m), receipts={},
                          status="running", coordinator_wakes=0, case=None, delegated=True)
            if parent_origin:
                state['parent_origin'] = copy.deepcopy(parent_origin)
            self.store._write(state)
            return self._view(state)

    def _view(self, state):
        if "manifest" not in state:
            return {**state, "status": "unregistered", "ready": []}
        state = copy.deepcopy(state)
        if "cases" in state:
            state["case"] = ledger.active(state)
        ready = []
        for name, job in state["jobs"].items():
            if job["status"] == "pending" and all(state["jobs"][d]["status"] in ("done", "skipped") for d in job["depends"]):
                ready.append(name)
        return {**state, "ready": ready}

    def read(self):
        with self.store._lock(False):
            return self._view(self.store._read())

    def choose(self):
        with self.store._lock():
            state = self.store._read()
            if "manifest" not in state:
                return {"status": "unregistered"}
            now = self.clock()
            changed = ledger.wake(state, now)
            for job in state['jobs'].values():
                if job['status'] == 'waiting_quota' and job['retry_at'] <= now:
                    job.update(status='pending')
                    changed = True
            if ledger.deliver(state, now) or changed:
                self.store._write(state)
            head = ledger.active(state)
            if head or state.get("escalated"):  # escalation halts automation without another wake
                return {"status": state["status"], "case_id": head["id"] if head else state["escalated"],
                        "case": copy.deepcopy(head)}
            m = state["manifest"]
            if m["kind"] == "task" and not m["execution_authorized"]:
                return {"status": "planning_barrier", "manifest_hash": state["manifest_hash"]}
            inflight = [j for j in state['jobs'].values() if j['status'] in ('starting', 'running')]
            parallel = m['kind'] == 'sprint' and all(
                j['kind'] in ('brainstorm', 'plan', 'plan_check') for j in inflight)
            if inflight and (not parallel or len(inflight) >= min(3, m.get('max_lanes', 3))):
                return {"status": "running"}
            # External jobs complete only through complete_task(); they are never model actions.
            ready = [n for n in self._view(state)["ready"] if state["jobs"][n]["kind"] not in EXTERNAL]
            if inflight:
                ready = [n for n in ready if state['jobs'][n]['kind'] in ('brainstorm', 'plan', 'plan_check')]
            exhausted = next((n for n in ready if state['jobs'][n]['attempts'] - state['jobs'][n].get('attempt_base', 0) >= ledger.MAX_ATTEMPTS), None)
            if exhausted:
                state['jobs'][exhausted]['status'] = 'needs_decision'
                ledger.open_case(state, 'job attempt budget exhausted; plan repair cannot reset it',
                                 {'job_id': exhausted}, now)
                ledger.deliver(state, now)
                self.store._write(state)
                return {'status': state['status'], 'case': copy.deepcopy(ledger.active(state))}
            if not ready:
                waits = [j for j in state['jobs'].values() if j['status'] == 'waiting_quota']
                if waits and not inflight:
                    return {'status': 'waiting_quota', 'retry_at': min(j['retry_at'] for j in waits)}
                if all(j["status"] in ("done", "skipped") for j in state["jobs"].values()):
                    return {"status": "done"}
                return {"status": "waiting"}
            blocked = {}
            if m["kind"] == "sprint":
                checks = [j for j in state["jobs"].values() if j["kind"] == "plan_check"]
                # Plan all commissioned tasks before opening execution lanes.
                planning = [n for n in ready if state["jobs"][n]["kind"] not in ("spawn", "sprint_gate")]
                if planning or not all(j["status"] == "done" for j in checks):
                    ready = planning
                else:
                    bound = self._authorization_hash(state)
                    if not m["execution_authorized"] or (state.get("authorization") or {}).get("hash") != bound:
                        return {"status": "planning_barrier", "manifest_hash": state["manifest_hash"],
                                "authorization_hash": bound}
                    ready, blocked = self._lanes(state, ready)
            revision = state["revision"]
            options = {n: "Run approved %s job for %s; dependencies and hard conditions passed" %
                       (state["jobs"][n]["kind"], state["jobs"][n].get("phase", state["jobs"][n].get("task", m["target"]))) for n in ready}
        if not options:
            return {"status": "blocked", "blocked": blocked} if blocked else {"status": "waiting"}
        decision = self._decide(m, state, options, revision)
        with self.store._lock():
            state = self.store._read()
            if state["revision"] != revision:
                return {"status": "changed"}
            job = state["jobs"][decision["choice"]]
            run_id = uuid.uuid4().hex
            job.update(status="starting", run_id=run_id, attempts=job["attempts"] + 1,
                       decision=decision, started_at=time.time())
            self.store._write(state)
            return {"status": "launch", "job_id": job["id"], "run_id": run_id, "decision": decision}

    def _decide(self, m, state, options, revision):
        """One legal action is a rule; Jev error/abstain/invalid takes the first legal action, never a wake."""
        names = list(options)
        if len(names) == 1:
            return {"source": "rule", "choice": names[0], "usage": None}
        request_id, response, failure, reason = uuid.uuid4().hex, {}, None, None
        try:
            response = self.client.choose({"target": m["target"], "plan_revision": m["plan_revision"],
                                            "ready_jobs": names,
                                            "completed": [n for n, j in state["jobs"].items() if j["status"] in ("done", "skipped")]},
                                          options, "Choose the next permitted workflow job. Prefer progress on the approved plan. "
                                          "Do not invent work, skip required checks or reinterpret business requirements.")
            failure = None if response.get("choice") in options else (
                "abstain" if response.get("choice") == "ABSTAIN" else "invalid")
        except JevError as exc:
            failure, reason = "unavailable", str(exc)  # static client messages; never key or response content
        # Persisted before the revision check: a raced decision was still billed.
        ledger.record_request(self.directory, "orchestration", request_id, self.clock(), target=m["target"],
                              plan_revision=m["plan_revision"], state_revision=revision, options=names,
                              failure_class=failure, reason=reason, **{k: response.get(k) for k in ("choice", "source", "model", "usage")})
        if failure:
            return {"source": "fallback", "choice": names[0], "usage": response.get("usage"),
                    "failure_class": failure, "request_id": request_id}
        return {**response, "request_id": request_id}

    def resolve_case(self, case_id, directive, expected_revision, trigger=None):
        """CAS directive for the delivered case; fix carries a verified, bounded findings decision."""
        with self.store._lock():
            state = self.store._read()
            if "manifest" not in state or state["revision"] != expected_revision:
                raise Conflict("stale or unregistered case decision")
            if directive in ('select_model', 'wait_quota'):
                from .quota import resolve
                resolve(self, state, case_id, directive, trigger, self.clock())
            elif directive == 'fix':
                from .review_update import accept
                accept(self, state, case_id, trigger, self.clock())
            else:
                ledger.resolve(state, case_id, directive, trigger, self.clock())
            resolved = next(c for c in state['cases'] if c['id'] == case_id)
            event_id = resolved.get('evidence', {}).get('event_id')
            if event_id and directive != 'defer':
                state['events'][event_id]['status'] = 'acked'
            self.store._write(state)
            self._park_resolved(state)
            return self._view(state)

    def recommend_models(self, case_id):
        from .quota import recommend
        return recommend(self, case_id)

    def _park_resolved(self, state):
        """Reconcile a resolved episode after a crash between state and registry writes."""
        directory = self.directory / 'sessions'
        if state['manifest']['kind'] != 'task' or not directory.is_dir():
            return
        from .sessions import SessionRegistry
        registry = SessionRegistry(directory, state['manifest']['target'])
        for case in state.get('cases', []):
            if case['status'] not in ('open', 'deferred'):
                registry.park_if_active(case['id'], case['plan_revision'], case['id'])

    def complete(self, job_id, run_id, receipt):
        with self.store._lock():
            state = self.store._read()
            job = state.get("jobs", {}).get(job_id)
            if job and job["kind"] in EXTERNAL:
                raise Conflict("external task completion must use complete_task")
            if not job or not run_id or job.get("run_id") != run_id:
                raise Conflict("stale/unknown job run")
            if run_id in state["receipts"]:
                if state["receipts"][run_id] != receipt:
                    raise Conflict("run receipt was reused with different facts")
                return self._view(state)
            state["receipts"][run_id] = copy.deepcopy(receipt)
            error = self._validate_receipt(state, job, receipt)
            if receipt.get('outcome') == 'quota' and isinstance(receipt.get('availability'), dict):
                job.update(status='needs_decision', receipt=receipt,
                           quota_attempts=job.get('quota_attempts', 0) + 1, attempts=max(0, job['attempts'] - 1))
                ledger.open_case(state, 'model quota requires leader selection',
                                 {'job_id': job_id, 'receipt': receipt}, self.clock())
            elif error:
                job.update(status="needs_decision", receipt=receipt)
                ledger.open_case(state, error, {"job_id": job_id, "receipt": receipt}, self.clock())
            else:
                job.update(status="done", receipt=receipt)
                if job["kind"] == "ship":
                    # The approved phase risk is a floor; a receipt can only raise it.
                    risk = max(int(receipt["risk"][1]), int(self._phase(state, job)["risk"][1]))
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
        phase = self._phase(state, job)
        if kind == "plan":
            if not isinstance(receipt.get("plan_sha256"), str) or not HASH.fullmatch(receipt["plan_sha256"]):
                return "plan receipt lacks the plan artifact hash"
        elif kind == "plan_check":
            plan = state["jobs"][job["task"] + ":plan"].get("receipt", {})
            if receipt.get("verdict") != "approve" or receipt.get("plan_sha256") != plan.get("plan_sha256"):
                return "plan check did not approve the exact plan artifact"
        elif kind == "red_write":
            return red.write_error(phase, receipt)
        elif kind == "red_check":
            return red.check_error(state, job, phase, receipt)
        elif kind == "write":
            if not SHA.fullmatch(receipt.get("head_sha", "")) or receipt.get("verified_light") is not True:
                return "writer did not supply verification evidence"
            if "red" in phase:
                return red.implementation_error(state, phase, receipt)
        elif kind == "ship":
            if (type(receipt.get("pr")) is not int or receipt["pr"] <= 0
                    or not SHA.fullmatch(receipt.get("head_sha", ""))
                    or receipt.get("risk") not in ("R0", "R1", "R2", "R3")
                    or not isinstance(receipt.get("changed_files"), list)):
                return "PR/risk/head evidence is missing"
            if not all(isinstance(f, str) and in_scope(f, phase["allowed_paths"]) for f in receipt["changed_files"]):
                return "changed files are outside the approved phase scope"
            mode = receipt.get("publication_mode")
            if mode in ("production", "trial") and (
                    receipt.get("branch") != phase["branch"] or not isinstance(receipt.get("repository"), str)
                    or receipt.get("base_branch") != ("dev" if mode == "production" else receipt.get("base_branch"))
                    or (mode == "trial" and (receipt.get("base_branch") in ("dev", "main")
                                             or not SHA.fullmatch(str(receipt.get("trial_base_sha")))))):
                return "published PR evidence is not bound to the approved repository/branch/base"
        elif kind in ("spec", "review", "risk", "security", "finish"):
            shipped = state["jobs"][job["phase"] + ":ship"].get("receipt", {})
            if receipt.get("reviewed_sha") != shipped.get("head_sha"):
                return "review or merge used a stale SHA"
            error = self._publication_error(job, kind, receipt, shipped)
            if error:
                return error
            if kind == "finish":
                if receipt.get("merged") is not True:
                    return "merge not confirmed by the existing gate/helper"
            elif kind == "risk":
                if receipt.get("decision") != "approve":
                    return "risk assessment does not authorize merge"
            else:
                if receipt.get("verdict") != "clean" or receipt.get("findings") != []:
                    return ledger.REVIEW_FINDINGS
                if not set(shipped["changed_files"]) <= set(receipt.get("files_checked", [])):
                    return "review did not cover actual changed files"
                if kind == "spec" and not set(phase["acceptance"]) <= set(receipt.get("checked_acceptance", [])):
                    return "spec check did not cover approved acceptance criteria"
                if kind == "security" and not receipt.get("review_markdown", "").startswith("[security-review " + shipped["head_sha"][:7] + "]"):
                    return "security review lacks the required exact-SHA header"
        elif kind in ("task_gate", "sprint_gate"):
            if receipt.get("gate_passed") is not True:
                return "gate outcome not confirmed"
            modes = [(j.get("receipt") or {}).get("publication_mode") for j in state["jobs"].values()]
            if "trial" in modes:
                # Only the trial task gate (trial-gate.sh, reported in trial mode) completes a trial, and only a trial.
                if (kind != "task_gate" or receipt.get("publication_mode") != "trial" or receipt.get("gate_mode") != "trial"
                        or "production" in modes):
                    return "a trial receipt can never satisfy a real task/sprint gate"
            elif receipt.get("publication_mode") == "trial" or receipt.get("gate_mode"):
                return "a trial gate receipt needs trial finish receipts"
        return None

    @staticmethod
    def _publication_error(job, kind, receipt, shipped):
        """Reviewed-publication receipts must be bound to the exact job/run/PR/head/files; trial never finishes."""
        mode, shipped_mode = receipt.get("publication_mode"), shipped.get("publication_mode")
        if shipped_mode not in ("production", "trial") and mode not in ("production", "trial"):
            return None  # legacy / demo flow
        if mode != shipped_mode:
            return "evidence publication mode differs from the shipped PR"
        if kind == "finish":
            trial = mode == "trial"
            merge = receipt.get("trial_merge")
            if (receipt.get("pr") != shipped.get("pr") or not SHA.fullmatch(str(receipt.get("merge_commit")))
                    or receipt.get("changed_files") != sorted(shipped.get("changed_files", []))
                    or receipt.get("base") != (shipped.get("base_branch") if trial else "dev")
                    or receipt.get("repository") != shipped.get("repository")
                    or (trial and (receipt.get("base") in ("dev", "main") or not isinstance(merge, dict)
                                   or merge.get("merge_commit") != receipt.get("merge_commit")
                                   or not SHA.fullmatch(str(merge.get("parent")))))):
                return "merge evidence is not bound to the shipped PR/files/%s base" % ("trial" if trial else "dev")
            return None
        ev = receipt.get("evidence")
        if (not isinstance(ev, dict) or ev.get("job_id") != job["id"] or ev.get("run_id") != job.get("run_id")
                or ev.get("phase") != job.get("phase") or ev.get("kind") != kind or ev.get("pr") != shipped.get("pr")
                or ev.get("head_sha") != shipped.get("head_sha")
                or ev.get("files") != sorted(shipped.get("changed_files", []))):
            return "review evidence is not bound to this job/run/PR/head/files"
        return None

    @staticmethod
    def _phase(state, job):
        return next((p for p in state["manifest"].get("phases", []) if p["id"] == job.get("phase")), None)

    @staticmethod
    def _authorization_hash(state):
        """Sprint authorization binds the commissioned manifest and every validated plan receipt."""
        receipts = {n: j.get("receipt") for n, j in sorted(state["jobs"].items()) if j["kind"] in ("plan", "plan_check")}
        return policy_hash({"manifest": {**state["manifest"], "execution_authorized": False},
                            "plan_receipts": receipts})

    def _lanes(self, state, ready):
        m, jobs_ = state["manifest"], state["jobs"]
        tasks = {t["id"]: t for t in m["tasks"]}
        # Started or spawned lanes count until their task gate is reported done.
        active = [t for t in tasks if jobs_[t + ":spawn"]["status"] != "pending"
                  and jobs_[t + ":task_done"]["status"] != "done"]
        limit = m.get("max_lanes", 3)
        allowed, blocked = [], {}
        for name in ready:
            if jobs_[name]["kind"] != "spawn":
                allowed.append(name)
                continue
            footprint = tasks[jobs_[name]["task"]].get("footprint") or []
            clash = next((t for t in active if not tasks[t].get("footprint") or any(
                overlaps(a, b) for a in footprint for b in tasks[t]["footprint"])), None)
            if not footprint:
                blocked[name] = "unknown footprint: the task must declare the paths it may touch"
            elif len(active) >= limit:
                blocked[name] = "lane cap %d reached" % limit
            elif clash:
                blocked[name] = "footprint overlaps active lane " + clash
            else:
                allowed.append(name)
        return allowed, blocked

    def complete_task(self, task_id, spawn_run_id, receipt):
        """External report from a spawned lane's own task gate; bound to the spawning run."""
        with self.store._lock():
            state = self.store._read()
            if state.get("manifest", {}).get("kind") != "sprint" or not isinstance(task_id, str):
                raise Conflict("task completion applies only to a registered sprint")
            job, spawn = state["jobs"].get(task_id + ":task_done"), state["jobs"].get(task_id + ":spawn")
            if (not job or not spawn_run_id or spawn.get("run_id") != spawn_run_id
                    or spawn["status"] != "done"):
                raise Conflict("task completion is not bound to the finished spawn run")
            if job["status"] == "done":
                if job["receipt"] != receipt:
                    raise Conflict("task completion was reported with different facts")
                return self._view(state)
            evidence = receipt.get("evidence") if isinstance(receipt, dict) else None
            if (not isinstance(evidence, dict) or set(receipt) != {"task_gate_passed", "evidence"}
                    or receipt["task_gate_passed"] is not True
                    or set(evidence) != {"merged_head_sha", "gate_log_sha256"}
                    or not all(isinstance(v, str) for v in evidence.values())
                    or not SHA.fullmatch(evidence["merged_head_sha"])
                    or not HASH.fullmatch(evidence["gate_log_sha256"])):
                raise ValueError("task completion needs task_gate_passed=true and gate evidence")
            job.update(status="done", run_id=spawn_run_id, receipt=copy.deepcopy(receipt), completed_at=time.time())
            self.store._write(state)
            return self._view(state)

    def authorize(self, plan_hash):
        with self.store._lock():
            state = self.store._read()
            if "manifest" not in state:
                raise Conflict("workflow is not registered")
            if state["manifest"]["kind"] == "sprint":
                if any(j["kind"] == "plan_check" and j["status"] != "done" for j in state["jobs"].values()):
                    raise Conflict("every commissioned task must pass plan check before authorization")
                bound = self._authorization_hash(state)
                if plan_hash != bound:
                    raise Conflict("authorization is stale or for a different plan")
                state["authorization"] = {"hash": bound, "plan_revision": state["manifest"]["plan_revision"]}
            elif state["manifest_hash"] != plan_hash:
                raise Conflict("authorization is for a different plan")
            state["manifest"]["execution_authorized"] = True
            state["manifest_hash"] = policy_hash(state["manifest"])
            self.store._write(state)
            return self._view(state)

    def amend_task(self, request):
        """Pre-spawn, content-addressed amendment of one commissioned task (issue #1931); see jev/amend.py."""
        from .amend import amend_task
        return amend_task(self, request)

    def patch(self, expected_revision, manifest):
        m = validate(self.root, manifest)
        with self.store._lock():
            state = self.store._read()
            old = state["manifest"]
            if 'active_plan' in state:
                raise Conflict('content-addressed plans require atomic content repair')
            if state.get('repair_count', 0) >= 2:
                raise Conflict('plan repair budget exhausted')
            if state["revision"] != expected_revision:
                raise Conflict("stale plan patch")
            if (m["target"] != old["target"] or m["kind"] != old["kind"]
                    or m["requirements_hash"] != old["requirements_hash"]
                    or m["plan_revision"] != old["plan_revision"] + 1):
                raise Conflict("patch changed identity/requirements or revision")
            if any(j["status"] in ("starting", "running") for j in state["jobs"].values()):
                raise Conflict("cannot rewrite a plan under an active job")
            if old["kind"] == "sprint" and any(j["kind"] in ("spawn", "task_done") and j["status"] != "pending"
                                               for j in state["jobs"].values()):
                # Lanes own their spawned tasks; a re-planned sprint would drop run bindings and respawn.
                raise Conflict("sprint execution has started; plan patches are only allowed before any spawn")
            approved_paths = {p for phase in old.get("phases", []) for p in phase["allowed_paths"]}
            if any(p not in approved_paths for phase in m.get("phases", []) for p in phase["allowed_paths"]):
                raise Conflict("scope expansion needs a leader decision")
            revised = jobs(m)
            if m["kind"] == "sprint":
                # Pre-execution re-plan: every plan receipt is invalidated, attempt budgets carry over.
                for name, record in revised.items():
                    record["attempts"] = state["jobs"].get(name, {}).get("attempts", 0)
            for phase in old.get("phases", []):
                replacement = next((p for p in m["phases"] if p["id"] == phase["id"]), None)
                finished = state["jobs"][phase["id"] + ":finish"]["status"] == "done"
                if finished and replacement != phase:
                    raise Conflict("completed phase history is immutable")
                if replacement == phase:
                    for name, record in state["jobs"].items():
                        if record.get("phase") == phase["id"]:
                            if record['status'] in ('done', 'skipped') and record['depends'] != revised[name]['depends']:
                                raise Conflict('completed dependency history is immutable')
                            revised[name] = {**record, 'depends': revised[name]['depends']}
                else:
                    for name, record in revised.items():
                        if record.get("phase") == phase["id"]:
                            record["attempts"] = state["jobs"].get(name, {}).get("attempts", 0)
            for phase in m.get('phases', []):
                ancestors = [p for p in old.get('phases', []) if any(overlaps(a, b)
                             for a in p['allowed_paths'] for b in phase['allowed_paths'])]
                if ancestors and phase['risk'] < max(p['risk'] for p in ancestors):
                    raise Conflict('patch lowered a risk floor')
                if phase not in old.get('phases', []):
                    for record in revised.values():
                        if record.get('phase') == phase['id']:
                            record['attempts'] = max([record['attempts']]+[
                                state['jobs'].get(p['id']+':'+record['kind'], {}).get('attempts', 0) for p in ancestors])
            state.update(manifest=m, manifest_hash=policy_hash(m), jobs=revised, status="running", case=None,
                         repair_count=state.get('repair_count', 0)+1,
                          authorization=None)
            ledger.supersede(state, self.clock())
            self._view(state)
            self.store._write(state)
            return self._view(state)
