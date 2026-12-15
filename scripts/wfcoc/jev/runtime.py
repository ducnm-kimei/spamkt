"""Connect Jev decisions to independently supervised registered workflow jobs."""
from pathlib import Path
import os
import sys
import time
import uuid
import subprocess

from . import ledger
from .artifacts import read_json, write_json
from .controller import Controller
from .jobs import Supervisor
from .engine import settings


class Runtime:
    def __init__(self, root, directory, controller=None, worker=None, publication_file=None):
        self.root, self.directory = Path(root).resolve(), Path(directory).absolute()
        self.controller = controller or Controller(self.root, self.directory)
        self.supervisor = Supervisor(self.root, self.directory / "jobs")
        # Only trusted caller code may inject a worker (external boundary fixtures).
        # Manifests/model decisions never carry executables or shell fragments.
        self.worker = Path(worker) if worker else Path(__file__).resolve().parents[1] / "jev-job.py"
        self.publication_file = Path(publication_file).absolute() if publication_file else None

    def _config(self):
        return settings(self.directory)

    def _launch(self, state, job, wait):
        run_id = job["run_id"]
        argv = [sys.executable, str(self.worker), "--root", str(self.root), "--state-dir", str(self.directory),
                 "--job-id", job["id"], "--run-id", run_id]
        if self.publication_file:
            argv += ["--publication-file", str(self.publication_file)]
        status = self.supervisor.status(run_id)
        if status["state"] == "absent":
            timeout = self._config().get("job_timeout_s", 7200)
            self.supervisor.submit(run_id, argv, self.root, timeout=timeout)
            status = self.supervisor.status(run_id)
        if status["state"] == "submitted":
            status = self.supervisor.start(run_id)
        if status["state"] == "running" and wait:
            status = self.supervisor.wait(run_id, wait)
        if status["state"] == "running":
            return {"status": "running", "job_id": job["id"], "run_id": run_id}
        if status["state"] == "reconciliation_required":
            receipt = {"outcome": "ambiguous", "reason": "supervisor disappeared; reconcile effects before retry",
                       "job_id": job["id"], "run_id": run_id}
        elif status["state"] == "completed":
            result_path = self.directory / "jobs" / run_id / "result.json"
            native = status["receipt"]
            if native["outcome"] != "succeeded" or not result_path.exists():
                receipt = {"outcome": "failed", "reason": "registered executor did not produce a successful typed result",
                           "job_outcome": native["outcome"], "exit_code": native["exit_code"]}
            else:
                result = read_json(result_path)
                if (not isinstance(result, dict) or result.get("job_id") != job["id"]
                        or result.get("run_id") != run_id or not isinstance(result.get("receipt"), dict)):
                    receipt = {"outcome": "invalid", "reason": "result does not belong to this workflow job/run"}
                else:
                    receipt = result["receipt"]
        else:
            return {"status": "waiting", "job_id": job["id"], "run_id": run_id}
        self.controller.complete(job["id"], run_id, receipt)
        view = self.controller.read()
        if view.get("case"):
            return self.controller.choose()
        return {"status": "done" if view["status"] == "done" else "progress",
                "job_id": job["id"], "run_id": run_id}

    def tick(self, wait=0):
        if type(wait) not in (int, float) or not 0 <= wait <= 30:
            raise ValueError("tick wait must be between 0 and 30 seconds")
        cfg = self._config()
        mode = cfg["mode"]
        state = self.controller.read()
        if mode == "off":
            return {"status": "off"}
        if state.get("status") == "unregistered":
            return {"status": "unregistered"}
        scope = "phase" if state["manifest"]["kind"] == "task" else (
            'planning_return' if any(j['kind'] in ('brainstorm', 'plan', 'plan_check')
                                     and j['status'] != 'done' for j in state['jobs'].values()) else 'leader')
        if scope not in cfg.get("scopes", []):
            return {"status": "scope_disabled", "scope": scope}
        if mode == "shadow":
            # Readiness observation only: never allocate Controller.choose's execution intent.
            file = self.directory / "shadow-workflow.json"
            cached = read_json(file) if file.exists() else None
            if cached and cached.get("state_revision") == state["revision"]:
                return {"status": "shadow", "cache_hit": True, "decision": cached["decision"]}
            options = {n: "Prepared workflow job " + n for n in state["ready"]}
            decision = {"source": "rule", "choice": None, "usage": None}
            if options:
                try:
                    decision = self.controller.client.choose({"target": state["manifest"]["target"]}, options,
                                                             "Choose the next permitted job; shadow only.")
                except ValueError:
                    decision = {"source": "unavailable", "choice": None, "usage": None}
            ledger.record_request(self.directory, "orchestration_shadow", uuid.uuid4().hex,
                                  time.time(), state_revision=state["revision"], response=decision)
            write_json(file, {"state_revision": state["revision"], "decision": decision})
            return {"status": "shadow", "cache_hit": False, "decision": decision}
        if (self.directory / "jobs/draining").exists():
            return {"status": "paused"}
        # Reconcile a durable intent before making any new workflow decision.
        parallel = state['manifest']['kind'] == 'sprint' and any(
            j['kind'] in ('brainstorm', 'plan', 'plan_check') and j['status'] != 'done'
            for j in state['jobs'].values())
        progress = None
        for job in state["jobs"].values():
            if job["status"] in ("starting", "running"):
                result = self._launch(state, job, 0 if parallel else wait)
                if not parallel:
                    return result
                progress = result
        state = self.controller.read()
        # PREP is a real runner constraint, not model judgment. Planning can run;
        # execution/gates cannot. Reconcile in-flight effects before this barrier.
        lane = self.directory.parent/'lane-of'
        sprint = state['manifest']['target'] if state['manifest']['kind'] == 'sprint' else (
            lane.read_text().strip() if lane.exists() else None)
        if sprint:
            main = self.root
            if (self.root/'.git').exists():
                output = subprocess.check_output(['git', '-C', str(self.root), 'worktree', 'list', '--porcelain'], text=True)
                main = Path(output.splitlines()[0].removeprefix('worktree '))
            planning = state['manifest']['kind'] == 'sprint' and any(
                j['kind'] in ('brainstorm', 'plan', 'plan_check') and j['status'] != 'done'
                for j in state['jobs'].values())
            if (main/'.cook2/prep'/sprint).exists() and not planning:
                return {'status': 'waiting_preparation'}
            hold = self.directory.parent/'runner/hold'
            if state['manifest']['kind'] == 'sprint' and not planning and hold.exists():
                try:
                    pid = int(hold.read_text().strip())
                    if pid <= 0:
                        raise ValueError('invalid hold pid')
                    os.kill(pid, 0)
                except (ValueError, ProcessLookupError):
                    pass
                else:
                    return {'status': 'waiting_hold'}
            slots = self.root/'scripts/cook2-lanes.sh'
            if (state['manifest']['kind'] == 'sprint' and not planning and slots.exists()
                    and any(state['jobs'][name]['kind'] == 'spawn' for name in state['ready'])):
                available = subprocess.run(['bash', str(slots), 'slots'], cwd=self.root,
                                           capture_output=True, text=True, timeout=30)
                try:
                    free = int(available.stdout.split()[-1]) if available.returncode == 0 else 0
                except (ValueError, IndexError):
                    free = 0
                if free <= 0:
                    return {'status': 'waiting_resources'}
        decision = self.controller.choose()
        if decision["status"] == "launch":
            state = self.controller.read()
            return self._launch(state, state["jobs"][decision["job_id"]], 0 if parallel else wait)
        if parallel and decision['status'] == 'running' and wait:
            active = next((j for j in state['jobs'].values() if j['status'] in ('starting', 'running')), None)
            if active:
                return self._launch(state, active, wait)
        if progress and decision['status'] == 'waiting':
            return progress
        return decision

    def stop(self):
        self.supervisor.drain()
        state = self.controller.read()
        result = []
        for job in state.get("jobs", {}).values():
            if job.get("run_id") and job["status"] in ("starting", "running"):
                result.append(self.supervisor.stop(job["run_id"]))
        native = self.directory / "coordinator-jobs"
        if native.is_dir():
            supervisor = Supervisor(self.root, native)
            for run_id in supervisor.drain():
                result.append(supervisor.stop(run_id))
        return result
