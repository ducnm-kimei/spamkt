"""Scoped retained task-coordinator session registry (JEV-07D foundation).

One file per task in a shared directory, one directory-wide ``flock``, atomic
writes (temp + fsync + ``os.replace``) like ``jev.state.Store``. On a *requested
task wake only* it decides whether the backend resumes an explicitly recorded
native session or reseeds a compact coordinator from durable state.

Integration (wired in ``coordinator.py`` / ``oc-backend.sh``):

1. A task-decision case needs judgment ->
   ``d = SessionRegistry(dir, task).decide_wake(case_id, revision, compat, ctx,
   exists=probe)``. ``d["action"] == "resume"``: run ``opencode run`` with
   ``d["args"]`` (always ``["--session", <sid>]``, never ``--continue``/``--last``).
   ``"reseed"``: run a fresh session seeded with ``d["packet"]``. Either way the
   packet (<= 9 KiB JSON) is the prompt delta.
2. After (or while polling) each CLI turn: ``record_turn(turn_id, sid, events)``
   with the parsed JSONL events. The first turn after a reseed binds the new SID.
   Steps are counted once by hashed part ID across turns and process restarts.
3. Directive accepted: ``park(case_id, revision, consumed_event)``. The session
   sleeps (``asleep``) and stays retained for the next wake.
4. ``oc_sweep`` skips ``all_retained_ids(dir)``; every other finished session may
   be deleted.
5. Task complete with no jobs/cases: ``dispose(open_jobs=0, open_cases=0)``
   returns the SID to delete; the registry is then ``disposed``.

Statuses: ``idle``, ``waiting_task_decision`` (wake claimed), ``awake`` (turn
recorded), ``asleep`` (parked), ``disposed``; never the legacy lane ``stopped``.
Only hashes and numbers are stored, never packet prose, model text or step IDs.

``coordinator.py`` wires this registry into the real ``oc-backend`` seam:
``decide_wake`` supplies the explicit ``--session`` args, ``record_turn`` runs after
each supervised turn, and ``oc_sweep`` skips ``all_retained_ids``. The sprint leader
uses a separate registry (``jev.leader.LeaderRegistry``); the two identities never
resume each other.
"""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

MAX_PACKET_BYTES = 9 * 1024
SUFFIX = ".session.json"
COMPAT_KEYS = ("backend", "provider", "model", "version", "data_dir_identity")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}")
_SID = re.compile(r"ses_[A-Za-z0-9]{6,64}")
PROBE_TIMEOUT = 30
_VERSION = re.compile(r"(?<![0-9])([0-9]+)\.[0-9]+")
_SECRET_KEY = re.compile(r"token|cookie|password|passwd|secret|api[_-]?key|_enc$|credential", re.I)
_SECRET_VALUE = re.compile(r"bearer\s+\S{8,}|\bsk-[A-Za-z0-9_-]{16,}|-----BEGIN", re.I)


class SessionError(ValueError):
    """Malformed input or unsafe registry content; never silently repaired."""


class Conflict(SessionError):
    """Valid input that the current lifecycle state does not permit."""


def export_commands(sid, version=None):
    """Ordered argv tails that export one native session: 2.x ``session export``, 1.x ``export``.

    1.x may exit 0 on an unknown ``session`` subcommand, so a parsed 1.x version never uses it. An unparsed
    version tries 2.x first, then 1.x.
    """
    match = _VERSION.search(version) if isinstance(version, str) else None
    new, old = ["session", "export", sid], ["export", sid]
    if not match:
        return [new, old]
    return [new] if int(match.group(1)) >= 2 else [old]


def native_session_exists(sid, version=None, binary="opencode", timeout=PROBE_TIMEOUT):
    """True only when the local OpenCode store can export ``sid``; the export itself is discarded."""
    try:
        validate_sid(sid)
    except SessionError:
        return False
    for tail in export_commands(sid, version):
        try:
            run = subprocess.run([binary, *tail], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, timeout=timeout)
        except (OSError, subprocess.SubprocessError):
            return False   # an unreadable local store cannot prove the session exists: renew on demand
        if run.returncode == 0:
            return True
    return False


def validate_ident(value, what):
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise SessionError("invalid " + what)
    return value


def validate_sid(value):
    if not isinstance(value, str) or not _SID.fullmatch(value):
        raise SessionError("invalid native session id")
    return value


def validate_compat(compat):
    if not isinstance(compat, dict) or set(compat) != set(COMPAT_KEYS):
        raise SessionError("compat needs exactly " + ", ".join(COMPAT_KEYS))
    for key in COMPAT_KEYS:
        if not isinstance(compat[key], str) or not compat[key].strip() or len(compat[key]) > 200:
            raise SessionError("invalid compat " + key)
    return {k: compat[k] for k in COMPAT_KEYS}


def data_identity(provider):
    """Hash of the account/data directory a native session belongs to (no credential is stored)."""
    from .context import digest
    path = Path(os.environ.get('XDG_DATA_HOME', str(Path.home() / '.local/share'))) / 'opencode'
    # Compare credential/account provenance without persisting credentials. A changed
    # login is incompatible and reseeds only on the next genuine wake.
    try:
        account = json.loads((path / 'auth.json').read_text()).get(provider)
    except (OSError, ValueError):
        account = None
    return digest(json.dumps({'directory': str(path), 'account': account}, sort_keys=True).encode())


def account_session(session, turn_id, events):
    """Count unique step ids and per-step token totals; no prose and no raw step id is stored."""
    anon = 0
    for event in events:
        if not isinstance(event, dict) or event.get("type") not in ("step_start", "step_finish"):
            continue
        part = event.get("part") if isinstance(event.get("part"), dict) else {}
        pid = part.get("id")
        if event["type"] == "step_start":
            if isinstance(pid, str) and pid:
                session["steps"][_hash(session["sid"], "s", pid)] = 1
            else:
                anon += 1
        elif isinstance(pid, str) and pid and isinstance(part.get("tokens"), dict):
            tokens = sum(v for v in part["tokens"].values() if type(v) is int and v >= 0)
            session["finish"][_hash(session["sid"], "f", pid)] = tokens
    tkey = _hash(session["sid"], "t", turn_id)
    session["anon"][tkey] = max(session["anon"].get(tkey, 0), anon)


def session_calls(session):
    return len(session.get("steps", {})) + sum(session.get("anon", {}).values())


# Back-compat aliases for the task-coordinator code below (one implementation for both identities).
_ident = validate_ident
_sid = validate_sid
_compat = validate_compat
_account = account_session
_calls = session_calls


def _hash(*parts):
    return hashlib.sha256("\0".join(parts).encode()).hexdigest()[:32]


def _scan_secrets(value, path="context"):
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str) or _SECRET_KEY.search(key):
                raise SessionError("secret-like key in " + path)
            _scan_secrets(item, path + "." + key)
    elif isinstance(value, list):
        for item in value:
            _scan_secrets(item, path)
    elif isinstance(value, str) and _SECRET_VALUE.search(value):
        raise SessionError("secret-like value in " + path)


def _empty(task_id):
    return {"schema_version": 1, "task_id": task_id, "status": "idle", "session": None,
            "reseed_next_wake": False, "lifetime_calls": 0, "last_consumed": None,
            "active_wake": None, "wakes": {}}


@contextmanager
def _locked(directory, exclusive=True):
    fd = os.open(Path(directory) / ".sessions.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield
    finally:
        os.close(fd)


def _load(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise SessionError("cannot safely read session registry") from exc
    try:
        with os.fdopen(fd, encoding="utf-8") as stream:
            state = json.load(stream)
    except ValueError as exc:
        raise SessionError("corrupt session registry; refusing to reset it") from exc
    if (not isinstance(state, dict) or state.get("schema_version") != 1
            or not isinstance(state.get("wakes"), dict) or "status" not in state
            or state.get("task_id") != Path(path).name[:-len(SUFFIX)]):
        raise SessionError("invalid session registry; refusing to reset it")
    return state


class SessionRegistry:
    """Retained coordinator session state for exactly one task.

    ``handoff_calls``/``max_calls`` mirror ``COOK2_OC_HANDOFF_CALLS``/``COOK2_OC_MAX_CALLS``
    and apply to the cumulative unique calls of the retained native session.
    """

    def __init__(self, directory, task_id, handoff_calls=80, max_calls=100):
        self.task_id = _ident(task_id, "task id")
        if not 0 < handoff_calls <= max_calls:
            raise SessionError("handoff_calls must be in (0, max_calls]")
        self.handoff_calls, self.max_calls = handoff_calls, max_calls
        self.directory = Path(directory)
        if self.directory.is_symlink():
            raise SessionError("registry directory must not be a symlink")
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = self.directory / (self.task_id + SUFFIX)

    def _read(self):
        return _load(self.path) or _empty(self.task_id)

    def _write(self, state):
        fd, tmp = tempfile.mkstemp(prefix=".session-", dir=self.directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(state, stream, sort_keys=True, allow_nan=False)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self.path)
            dir_fd = os.open(self.directory, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def _sid_elsewhere(self, sid):
        return any(sid in _retained(_load(p)) for p in self.directory.glob("*" + SUFFIX) if p != self.path)

    def status(self):
        with _locked(self.directory, False):
            return self._read()["status"]

    def usage(self):
        """Cumulative accounting of the bound native session (numbers only)."""
        with _locked(self.directory, False):
            state = self._read()
        session = state["session"] or {}
        return {"calls": _calls(session), "tokens": sum(session.get("finish", {}).values()),
                "lifetime_calls": state["lifetime_calls"],
                "reseed_next_wake": state["reseed_next_wake"]}

    def retained_ids(self):
        """This task's native SID protected from sweep (empty once disposed/unbound)."""
        with _locked(self.directory, False):
            return _retained(self._read())

    def active_episode(self):
        with _locked(self.directory, False):
            state = self._read()
            if not state['active_wake']:
                return None
            case_id, revision = state['active_wake'].rsplit('@', 1)
            return {'case_id': case_id, 'revision': int(revision),
                    'wake_id': _hash(self.task_id, case_id, revision)}

    def bootstrap(self, sid, compat, events):
        """Adopt the completed task bootstrap turn without creating a synthetic wake."""
        sid, compat = _sid(sid), _compat(compat)
        with _locked(self.directory):
            state = self._read()
            if state['session']:
                if state['session']['sid'] != sid or state['session']['compat'] != compat:
                    raise Conflict('bootstrap cannot replace a retained task coordinator')
                return
            if state['status'] != 'idle' or self._sid_elsewhere(sid):
                raise Conflict('bootstrap is not an unbound task coordinator')
            session = {'sid': sid, 'compat': compat, 'steps': {}, 'finish': {}, 'anon': {}}
            _account(session, 'bootstrap', events)
            state.update(session=session, status='asleep', lifetime_calls=_calls(session),
                         reseed_next_wake=_calls(session) >= self.handoff_calls)
            self._write(state)

    def decide_wake(self, case_id, revision, compat, durable_context, exists=None):
        """Claim the one coordinator wake for ``(case_id, revision)``.

        Returns ``{"action": "resume"|"reseed", "sid", "args", "reason", "wake_id",
        "duplicate", "packet"}``. Resume requires a bound, compatible, existing
        (``exists(sid)`` when given) session under budget. ``durable_context`` must
        hold ``current_facts`` (plus ``goal`` and ``plan`` on reseed) and optional
        ``delta``; it is checked for secrets and rendered into a <= 9 KiB packet that
        is never stored. A repeated claim of the same case/revision returns the
        recorded decision with ``duplicate=True``.
        """
        case_id = _ident(case_id, "case id")
        if type(revision) is not int or revision < 0:
            raise SessionError("invalid case revision")
        compat = _compat(compat)
        if not isinstance(durable_context, dict):
            raise SessionError("durable context must be an object")
        _scan_secrets(durable_context)
        key = "%s@%d" % (case_id, revision)
        with _locked(self.directory):
            state = self._read()
            if state["status"] == "disposed":
                raise Conflict("task coordinator was disposed")
            if key in state["wakes"]:
                wake = state["wakes"][key]
                if wake["parked"] or state["active_wake"] != key:
                    raise Conflict("wake already consumed for this case revision")
                return self._decision(state, case_id, revision, wake, durable_context, True)
            if state["active_wake"]:
                raise Conflict("coordinator is busy with another task decision")
            seen = [w["revision"] for k, w in state["wakes"].items() if k.split("@")[0] == case_id]
            if seen and revision <= max(seen):
                raise Conflict("stale case revision")
            session, reason = state["session"], None
            if not session:
                reason = "unbound"
            elif session["compat"] != compat:
                reason = "incompatible"
            elif state["reseed_next_wake"] or _calls(session) >= self.max_calls:
                reason = "budget"
            elif exists is not None and not exists(session["sid"]):
                reason = "missing"
            wake = {"revision": revision, "action": "reseed" if reason else "resume",
                    "reason": reason, "sid": None if reason else session["sid"],
                    "compat": compat, "parked": False}
            decision = self._decision(state, case_id, revision, wake, durable_context, False)
            wake["packet_sha256"] = hashlib.sha256(decision["packet"].encode()).hexdigest()
            state["wakes"][key] = wake
            state["active_wake"] = key
            state["status"] = "waiting_task_decision"
            self._write(state)
            return decision

    def _decision(self, state, case_id, revision, wake, context, duplicate):
        required = ("current_facts",) + (("goal", "plan") if wake["action"] == "reseed" else ())
        for name in required:
            if not context.get(name):
                raise SessionError("durable context lacks " + name)
        body = {"task_id": self.task_id, "case_id": case_id, "revision": revision,
                "mode": wake["action"], "last_consumed": state["last_consumed"],
                "current_facts": context["current_facts"], "delta": context.get("delta", [])}
        if wake["action"] == "reseed":
            body.update(goal=context["goal"], plan=context["plan"])
        packet = json.dumps(body, ensure_ascii=False, sort_keys=True, allow_nan=False)
        if len(packet.encode()) > MAX_PACKET_BYTES:
            raise SessionError("coordinator packet exceeds 9 KiB; narrow the case context")
        sid = wake["sid"]
        return {"action": wake["action"], "sid": sid, "args": ["--session", sid] if sid else [],
                "reason": wake["reason"], "wake_id": _hash(self.task_id, case_id, str(revision)),
                "duplicate": duplicate, "packet": packet, "compat": dict(wake["compat"])}

    def record_turn(self, turn_id, sid, events):
        """Account one CLI turn of the active wake (idempotent; re-read output may grow).

        Unique ``step_start`` part IDs are calls (ID-less steps: max per turn); token totals
        are kept per hashed ``step_finish``. A reseed's first turn binds ``sid``; another SID
        or one owned by another task is a Conflict. ``handoff_calls`` only flags the next wake.
        """
        turn_id, sid = _ident(turn_id, "turn id"), _sid(sid)
        with _locked(self.directory):
            state = self._read()
            key = state["active_wake"]
            if not key:
                raise Conflict("no active task wake; normal phases never touch the coordinator")
            if self._sid_elsewhere(sid):
                raise Conflict("native session belongs to another task")
            wake, session = state["wakes"][key], state["session"]
            if wake["action"] == "reseed":  # first turn binds the fresh session; later claims resume it
                if session and session['sid'] != sid:
                    state.setdefault('pending_delete', []).append({'sid': session['sid'], 'compat': session['compat']})
                session = {"sid": sid, "compat": wake["compat"], "steps": {}, "finish": {}, "anon": {}}
                state["session"], state["reseed_next_wake"] = session, False
                wake["action"], wake["sid"] = "resume", sid
            elif not session or session["sid"] != sid:
                raise Conflict("turn does not belong to the retained session")
            before = _calls(session)
            _account(session, turn_id, events)
            state["lifetime_calls"] += _calls(session) - before
            if _calls(session) >= self.handoff_calls:
                state["reseed_next_wake"] = True
            state["status"] = "awake"
            self._write(state)

    def park(self, case_id, revision, consumed_event):
        """Finish the active wake: record the last consumed event marker and sleep."""
        key = "%s@%d" % (_ident(case_id, "case id"), revision)
        consumed_event = _ident(consumed_event, "consumed event")
        with _locked(self.directory):
            state = self._read()
            if state["active_wake"] != key:
                if (state['wakes'].get(key, {}).get('parked')
                        and state['last_consumed'] == consumed_event):
                    return
                raise Conflict("case revision is not the active wake")
            state["wakes"][key]["parked"] = True
            state["active_wake"], state["last_consumed"] = None, consumed_event
            state["status"] = "asleep" if state["session"] else "idle"
            self._write(state)

    def park_if_active(self, case_id, revision, consumed_event):
        key = '%s@%d' % (_ident(case_id, 'case id'), revision)
        with _locked(self.directory):
            state = self._read()
            if state['active_wake'] != key:
                return False
            state['wakes'][key]['parked'] = True
            state['active_wake'], state['last_consumed'] = None, _ident(consumed_event, 'consumed event')
            state['status'] = 'asleep' if state['session'] else 'idle'
            self._write(state)
            return True

    def dispose(self, open_jobs, open_cases):
        """Release the task coordinator after completion; returns the SID to delete."""
        if type(open_jobs) is not int or type(open_cases) is not int or min(open_jobs, open_cases) < 0:
            raise SessionError("open job/case counts must be non-negative integers")
        with _locked(self.directory):
            state = self._read()
            if open_jobs or open_cases or state["active_wake"]:
                raise Conflict("task still has jobs, cases or an active wake")
            sid = (state["session"] or {}).get("sid")
            if sid:
                state.setdefault('pending_delete', []).append({'sid': sid, 'compat': state['session']['compat']})
            state["status"], state["session"] = "disposed", None
            self._write(state)
            return sid

    def cleanup_requests(self):
        with _locked(self.directory, False):
            return self._read().get('pending_delete', [])

    def deleted(self, sid):
        _sid(sid)
        with _locked(self.directory):
            state = self._read()
            state['pending_delete'] = [r for r in state.get('pending_delete', []) if r['sid'] != sid]
            self._write(state)


def _retained(state):
    return [state["session"]["sid"]] if state["status"] != "disposed" and state["session"] else []


def all_retained_ids(directory):
    """Every registered, not yet disposed coordinator SID in ``directory`` (for oc_sweep)."""
    if not Path(directory).is_dir():
        return []
    with _locked(directory, False):
        return sorted(sid for path in Path(directory).glob("*" + SUFFIX) for sid in _retained(_load(path)))
