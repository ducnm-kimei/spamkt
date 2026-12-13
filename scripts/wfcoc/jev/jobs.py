"""Durable, supervised controller jobs that outlive the model turn that requested them.

Trust boundary: ``submit`` must be called only by trusted runtime code with a fixed
helper argv/cwd chosen by the workflow itself. Never build argv, cwd or env from model
output. There is no shell; argv is executed directly. Child stdout/stderr go to private
logs in the run directory and are never copied into receipts or model context.

The spec is persisted in ``intent.json`` inside the worktree, where a same-user sandboxed
writer can read it (mode 0600 and a read-only mount do not separate same-user processes).
So ``env`` is reduced to ``safe_env``: an explicit allow-list of nonsecret process/locale/
account-location variables. Everything else (tokens, API keys, any unknown name, a proxy URL
with credentials, inline config content) is dropped before persisting AND again when the
worker launches the job, so an intent written earlier cannot forward it either. A job that
needs authentication resolves it itself in its own trusted launch (its login files or key
file under the account's HOME/XDG location), never through this spec. ``env=None`` keeps
inheriting the worker's own environment, which is never written to disk.

Layout per run (``<directory>/<run_id>/``): ``intent.json`` (immutable spec, written
before any spawn), ``worker.json`` (self-registered worker/child PID + Linux start
identity; its presence means the side effect may have begun), ``receipt.json``
(immutable, create-only), ``stop.json``, ``stdout.log``/``stderr.log`` and lock files.
A worker holds ``run.lock`` for its whole life, so at most one worker executes a run.
If a worker vanishes after registering and before its receipt, the run is
``reconciliation_required`` and is never executed again automatically.
"""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import signal
import subprocess
import sys
import tempfile
import time

RUN_ID = re.compile(r"[0-9a-f]{32}")
BOOT = "/proc/sys/kernel/random/boot_id"
CLEANUP_SETTLE = 5.0     # seconds SIGKILL is retried before cleanup is declared unproven


# Nonsecret variables a job may carry in its persisted spec. HOME/XDG_* only locate the account's existing
# login/config files; they hold no credential themselves.
SAFE_ENV = frozenset({
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TZ", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"})
PROXY_ENV = frozenset(name for name in SAFE_ENV if name.lower().endswith("_proxy") and name.lower() != "no_proxy")


# Closed extra set for the native coordinator launch only (``submit(..., native=True)``): the *locations* the trusted launch
# (oc-backend.sh ``oc_start``/``oc_dump``) reads from the runner: its key file, its masking auth file and its CLI executable.
# They are paths, not credentials; the key file's content is read by the launch itself and never enters the spec. Not a
# prefix rule: no other COOK2_*/WFC_* name, no COOK2_OC_ENV_PASS, no inline config or key value is ever allowed.
NATIVE_LAUNCH_ENV = frozenset({"COOK2_OC_ENV", "COOK2_OC_AUTH", "COOK2_OC_BIN"})


def safe_env(env, native=False):
    """The allow-listed, nonsecret subset of ``env`` (None stays None). Never raises on content."""
    if env is None:
        return None
    safe = {}
    for name, value in env.items():
        if "\0" in value:
            continue
        if name in NATIVE_LAUNCH_ENV:
            if native and value and "\n" not in value and "\r" not in value:
                safe[name] = value
            continue
        if not (name in SAFE_ENV or name.startswith("LC_")):
            continue
        if name in PROXY_ENV and "@" in value.split("://", 1)[-1].split("/", 1)[0]:
            continue                       # user:password@host would be a credential
        safe[name] = value
    return safe


class Conflict(ValueError):
    pass


def _boot():
    return Path(BOOT).read_text().strip()


def _proc(pid):
    """Linux /proc identity of a live (non-zombie) process, or None."""
    try:
        with open(f"/proc/{int(pid)}/stat", encoding="utf-8") as stream:
            fields = stream.read().rsplit(")", 1)[1].split()
    except (OSError, ValueError, IndexError):
        return None
    if fields[0] in "ZX":
        return None
    return {"pgid": int(fields[2]), "sid": int(fields[3]), "start": fields[19]}


def _signal_verified(pid, start, sig):
    """Signal a process only through a pidfd bound to the recorded identity."""
    try:
        fd = os.pidfd_open(pid)
    except OSError:
        return False
    try:
        info = _proc(pid)
        if not info or info["start"] != start:
            return False
        signal.pidfd_send_signal(fd, sig)
        return True
    except ProcessLookupError:
        return False
    finally:
        os.close(fd)


def _members(reg):
    """Live processes left in a registered worker's session (the job's process tree).

    The worker is a session leader whose identity is recorded before any spawn, so
    the job's processes are identifiable even if the worker died before recording
    its child. A session id is not reused while any member lives; a different
    leader start time or boot id means reuse and matches nothing."""
    try:
        sid, start, boot = int(reg["sid"]), int(reg["start"]), reg["boot"]
    except (KeyError, TypeError, ValueError):
        return []
    if boot != _boot() or sid != reg.get("pid"):
        return []
    found = []
    for entry in os.scandir("/proc"):
        info = _proc(entry.name) if entry.name.isdigit() else None
        if info and info["sid"] == sid and int(info["start"]) >= start:
            found.append((int(entry.name), info["start"]))
    if any(pid == sid and st != str(start) for pid, st in found):
        return []
    return [m for m in found if m[0] != sid]


def _wait_pid(pid, timeout):
    try:
        fd = os.pidfd_open(pid)
    except OSError:
        return True
    try:
        return bool(select.select([fd], [], [], max(timeout, 0))[0])
    finally:
        os.close(fd)


def _terminate_members(reg, grace, settle=None):
    """Reap every verified member of the worker's session, in every process group.

    SIGTERM to all, wait up to ``grace`` for ALL of them, then SIGKILL until none is left or ``settle`` passes.
    Returns True only when no member remains, i.e. cleanup is proven; False means a member could not be reaped and
    the caller must not claim the job finished."""
    members = _members(reg)
    for pid, start in members:
        _signal_verified(pid, start, signal.SIGTERM)
    settle = CLEANUP_SETTLE if settle is None else settle
    deadline = time.monotonic() + (grace if members else 0)
    while _members(reg) and time.monotonic() < deadline:
        time.sleep(0.02)
    deadline = time.monotonic() + settle
    while True:
        left = _members(reg)
        if not left:
            return True
        if time.monotonic() >= deadline:
            return False
        for pid, start in left:
            _signal_verified(pid, start, signal.SIGKILL)
        time.sleep(0.02)


def _fsync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write(path, value, create_only=False):
    """Atomic JSON write; create_only uses link() so an existing file is never replaced."""
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, sort_keys=True, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        if create_only:
            os.link(tmp, path)
        else:
            os.replace(tmp, path)
        _fsync_dir(path.parent)
        return True
    except FileExistsError:
        return False
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _read(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, encoding="utf-8") as stream:
        return json.loads(stream.read(1 << 20))


@contextmanager
def _flock(path, mode):
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, mode)
        yield fd
    finally:
        os.close(fd)


def _safe_cwd(root, cwd):
    """Absolute, normalized, symlink-free directory inside the approved root."""
    cwd = str(cwd)
    if not os.path.isabs(cwd) or os.path.normpath(cwd) != cwd or os.path.realpath(cwd) != cwd:
        raise ValueError("cwd must be an absolute, normalized, symlink-free path")
    if os.path.commonpath([root, cwd]) != root or not os.path.isdir(cwd):
        raise ValueError("cwd must be a directory inside the approved root")
    return cwd


class Supervisor:
    def __init__(self, root, directory):
        self.root = os.path.realpath(root)
        if str(root) != self.root and os.path.abspath(root) != self.root:
            raise ValueError("approved root must not be a symlink")
        self.directory = Path(os.path.abspath(directory))
        if self.directory.is_symlink() or os.path.realpath(self.directory) != str(self.directory):
            raise ValueError("job directory must not be a symlink")
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)

    def _run(self, run_id):
        if not isinstance(run_id, str) or not RUN_ID.fullmatch(run_id):
            raise ValueError("run_id must be 32 lowercase hex characters")
        return self.directory / run_id

    def submit(self, run_id, argv, cwd, timeout, grace=5.0, env=None, native=False):
        run = self._run(run_id)
        if (not isinstance(argv, list) or not argv or not os.path.isabs(argv[0] if isinstance(argv[0], str) else "")
                or any(not isinstance(a, str) or "\0" in a for a in argv)):
            raise ValueError("argv must be a non-empty list of strings with an absolute executable")
        for value, high in ((timeout, 86400), (grace, 60)):
            if type(value) not in (int, float) or not 0 < value <= high:
                raise ValueError("timeout/grace out of bounds")
        if env is not None and (not isinstance(env, dict) or any(
                not isinstance(k, str) or not isinstance(v, str) for k, v in env.items())):
            raise ValueError("env must map strings to strings")
        spec = {"argv": argv, "cwd": _safe_cwd(self.root, cwd), "timeout": timeout,
                "grace": grace, "env": safe_env(env, native is True)}
        if native is True:
            spec["native"] = True        # only then may the closed NATIVE_LAUNCH_ENV locations be carried (and re-applied below)
        digest = hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()
        intent = {"schema_version": 1, "run_id": run_id, "root": self.root,
                  "spec": spec, "spec_sha256": digest}
        with _flock(self.directory / ".submit.lock", fcntl.LOCK_EX):
            run.mkdir(mode=0o700, exist_ok=True)
            if run.is_symlink():
                raise ValueError("run directory must not be a symlink")
            if not _write(run / "intent.json", intent, create_only=True):
                existing = _read(run / "intent.json")
                if existing != intent:
                    raise Conflict("run_id was reused with a different job spec")
        return intent

    def _status(self, run):
        intent = _read(run / "intent.json") if run.is_dir() else None
        if intent is None:
            return {"state": "absent"}
        receipt = _read(run / "receipt.json")
        if receipt is not None:
            return {"state": "completed", "receipt": receipt}
        reg = _read(run / "worker.json")
        try:
            with _flock(run / "run.lock", fcntl.LOCK_SH | fcntl.LOCK_NB):
                pass
        except BlockingIOError:
            return {"state": "running", "worker": reg}
        if reg is None:
            return {"state": "submitted"}
        alive = bool(_members(reg))
        return {"state": "reconciliation_required", "worker": reg, "child_alive": alive}

    def _control(self, run_id):
        run = self._run(run_id)
        if run.is_symlink() or not (run / "intent.json").exists():
            return run, None
        return run, _flock(run / ".ctl.lock", fcntl.LOCK_EX)

    def status(self, run_id):
        run, lock = self._control(run_id)
        if lock is None:
            return {"state": "absent"}
        with lock:
            return self._status(run)

    reconcile = status

    def _spawn(self, run_id):
        """Launch a detached worker; returns its readiness pipe (worker registers itself)."""
        run = self._run(run_id)
        read_end, write_end = os.pipe()
        subprocess.run([sys.executable, "-I", os.path.abspath(__file__), "--worker", str(run),
                        str(write_end)], cwd=run, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, pass_fds=[write_end], start_new_session=True,
                       check=True, timeout=30)
        os.close(write_end)
        return read_end

    def start(self, run_id):
        run, lock = self._control(run_id)
        if lock is None:
            return {"state": "absent"}
        with lock:
            status = self._status(run)
            if status["state"] != "submitted":
                return status
            if (self.directory / "draining").exists():
                raise Conflict("supervisor is draining; no new jobs start")
            ready = self._spawn(run_id)
            try:
                select.select([ready], [], [], 30)
            finally:
                os.close(ready)
            return self._status(run)

    def wait(self, run_id, timeout):
        """Block until the run leaves 'running' or the timeout passes (pidfd, no busy loop)."""
        deadline = time.monotonic() + timeout
        while True:
            status = self.status(run_id)
            remaining = deadline - time.monotonic()
            if status["state"] != "running" or remaining <= 0:
                return status
            reg = status.get("worker") or {}
            if _proc(reg.get("pid", 0)) and _proc(reg["pid"])["start"] == reg.get("start"):
                _wait_pid(reg["pid"], remaining)
            else:
                select.select([], [], [], min(0.05, remaining))   # worker still registering

    def stop(self, run_id, grace=5.0):
        """Stop one run of this target: cancel it, signal its verified worker, or reap orphans."""
        run, lock = self._control(run_id)
        if lock is None:
            return {"state": "absent"}
        with lock:
            status = self._status(run)
            if status["state"] in ("absent", "completed"):
                return status
            _write(run / "stop.json", {"requested": True})
            reg = status.get("worker") or _read(run / "worker.json")
            if status["state"] == "submitted":
                try:                         # a worker holding the lock sees stop.json itself
                    with _flock(run / "run.lock", fcntl.LOCK_EX | fcntl.LOCK_NB):
                        if _read(run / "worker.json") is None:
                            _write(run / "receipt.json", {"run_id": run_id, "outcome": "cancelled",
                                                          "exit_code": None}, create_only=True)
                except BlockingIOError:
                    pass
            elif status["state"] == "running" and reg and reg.get("boot") == _boot():
                _signal_verified(reg["pid"], reg["start"], signal.SIGTERM)
            elif status["state"] == "reconciliation_required":
                _terminate_members(reg, grace)
            return self._status(run)

    def drain(self):
        """Refuse new starts for this target and return the run ids still running."""
        _write(self.directory / "draining", {"draining": True})
        runs = (p.name for p in self.directory.iterdir() if RUN_ID.fullmatch(p.name))
        return sorted(r for r in runs if self.status(r)["state"] == "running")

    def resume(self):
        (self.directory / "draining").unlink(missing_ok=True)


def _worker(run, ready_fd):
    """Detached worker: one per run (flock), checks receipt/registration before any effect."""
    if os.fork():
        os._exit(0)                         # reparent the worker; the launcher is reaped at once
    os.setsid()
    run = Path(run)
    wake_r, wake_w = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    stopping = []
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: stopping.append(1))
    signal.set_wakeup_fd(wake_w)

    def ready():
        try:
            os.write(ready_fd, b"1")
        except OSError:
            pass                             # the launching controller crashed; carry on
        os.close(ready_fd)

    try:
        lock = os.open(run / "run.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return ready()                       # another worker owns this run
    intent = _read(run / "intent.json")
    if _read(run / "receipt.json") is not None or _read(run / "worker.json") is not None:
        return ready()                       # done, or a lost attempt needs reconciliation
    me = _proc(os.getpid())
    reg = {"pid": os.getpid(), "start": me["start"], "sid": me["sid"], "boot": _boot(), "child": None}
    _write(run / "worker.json", reg)
    ready()
    spec, began = intent["spec"], time.time()
    receipt = {"schema_version": 1, "run_id": intent["run_id"], "spec_sha256": intent["spec_sha256"],
               "worker_pid": reg["pid"], "started_at": began, "exit_code": None,
               "stdout": "stdout.log", "stderr": "stderr.log"}

    def finish(outcome, code=None):
        receipt.update(outcome=outcome, exit_code=code, finished_at=time.time(),
                       duration_s=round(time.time() - began, 3))
        _write(run / "receipt.json", receipt, create_only=True)

    if stopping or (run / "stop.json").exists():
        return finish("cancelled")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    out, err = (os.open(run / name, flags, 0o600) for name in ("stdout.log", "stderr.log"))
    try:
        cwd = _safe_cwd(intent["root"], spec["cwd"])
        child = subprocess.Popen(spec["argv"], cwd=cwd, stdin=subprocess.DEVNULL, stdout=out,
                                 stderr=err, env=safe_env(spec["env"], spec.get("native") is True), process_group=0)
    except (OSError, ValueError):
        return finish("spawn_failed")
    finally:
        os.close(out), os.close(err)
    info = _proc(child.pid) or {"start": "0"}   # unreaped child keeps its pid/pgid reserved
    reg["child"] = {"pid": child.pid, "start": info["start"], "sid": reg["sid"]}
    _write(run / "worker.json", reg)
    receipt["child_pid"] = child.pid
    pidfd, deadline, outcome = os.pidfd_open(child.pid), began + spec["timeout"], None
    while outcome is None:
        if stopping:
            outcome = "stopped"
            break
        remaining = deadline - time.time()
        if remaining <= 0:
            outcome = "timed_out"
            break
        if pidfd in select.select([pidfd, wake_r], [], [], remaining)[0]:
            break
        while True:
            try:
                os.read(wake_r, 64)
            except BlockingIOError:
                break
    if outcome:
        _killpg(child.pid, signal.SIGTERM)
        if not select.select([pidfd], [], [], spec["grace"])[0]:
            _killpg(child.pid, signal.SIGKILL)
    _killpg(child.pid, signal.SIGKILL)       # no stray members of a finished job's group
    code = child.wait()
    # A job may start members in other process groups of this session (native CLI: `setpgrp`). They are verified by
    # session + recorded start identity and reaped before any terminal receipt; if that cannot be proven the run
    # stays reconciliation_required (child_alive) and is never reported finished or executed again.
    if not _terminate_members(reg, 0 if outcome is None else spec["grace"]):
        return
    finish(outcome or ("succeeded" if code == 0 else "failed"), code)


def _killpg(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        pass


if __name__ == "__main__" and sys.argv[1:2] == ["--worker"]:
    _worker(sys.argv[2], int(sys.argv[3]))
