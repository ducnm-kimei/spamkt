"""One retained native leader session per sprint/worktree, kept apart from task coordinators.

The OpenCode leader is an `opencode run` process. Before this registry every wake opened a fresh session and ``oc_sweep``
deleted the last one, so the leader re-read its rules and history on every leader-tick event, restart, rotation and limit
recovery. A sprint leader now records exactly one explicit native SID (with the route/version/account identity and the
cumulative unique calls and context of that session) and every normal wake resumes it with ``--session <sid>``. Never
``--continue``/``--last``: a global selector could pick another task's session.

The binding is renewed (a fresh session from the durable sprint state) only when the retained one cannot be continued:

* ``unbound``      - nothing was recorded yet;
* ``incompatible`` - provider, model, OpenCode version or account/data directory changed;
* ``missing``      - ``opencode session export`` (2.x) / ``opencode export`` (1.x) no longer knows the SID;
* ``calls``        - the cumulative model-call budget of the retained session is used up;
* ``context``      - its context reached the configured renewal limit.

Task scoped coordinators keep their own registry (``jev.sessions.SessionRegistry`` under
``.cook2/<task>/jev/sessions``). The two identities are stored separately, never listed by the other registry, and a turn of
an unrelated SID is refused. Only identifiers and numbers are stored: no prompt, model text or raw step id.
"""
import fcntl
import json
import os
from contextlib import contextmanager
from pathlib import Path
import tempfile

from .sessions import (SessionError, account_session, session_calls,
                       validate_compat, validate_ident, validate_sid)

SCHEMA_VERSION = 1
MAX_CALLS = 100
CONTEXT_LIMIT = 120000


class LeaderError(SessionError):
    """Malformed input, a corrupt registry or a turn that does not belong to the retained leader session."""


def _context(events):
    """Largest context size seen in this turn (input + cache read/write of a step_finish); numbers only."""
    size = 0
    for event in events:
        if not isinstance(event, dict) or event.get("type") != "step_finish":
            continue
        part = event.get("part") if isinstance(event.get("part"), dict) else {}
        tokens = part.get("tokens") if isinstance(part.get("tokens"), dict) else {}
        cache = tokens.get("cache") if isinstance(tokens.get("cache"), dict) else {}
        values = []
        for value in (tokens.get("input"), cache.get("read"), cache.get("write")):
            if value is None:
                values.append(0)          # providers that omit a field report no cache part, not a broken turn
            elif type(value) is int and value >= 0:
                values.append(value)
            else:
                values = None
                break
        if values is not None and sum(values) == 0 and type(tokens.get("total")) is int and tokens["total"] >= 0:
            # 2.x may report only the turn total; an upper bound is safe for a renewal decision
            values = [tokens["total"]]
        if values is not None:
            size = max(size, sum(values))
    return size


def _target(value):
    try:
        return validate_ident(value, "target")
    except SessionError as exc:
        raise LeaderError(str(exc)) from exc


def _turn(value):
    try:
        return validate_ident(value, "turn id")
    except SessionError as exc:
        raise LeaderError(str(exc)) from exc


def _sid(value):
    try:
        return validate_sid(value)
    except SessionError as exc:
        raise LeaderError(str(exc)) from exc


def _compat(value):
    try:
        return validate_compat(value)
    except SessionError as exc:
        raise LeaderError(str(exc)) from exc


def _empty(target):
    return {"schema_version": SCHEMA_VERSION, "target": target, "session": None, "lifetime_calls": 0}


def _load(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise LeaderError("cannot safely read the leader session registry") from exc
    try:
        with os.fdopen(fd, encoding="utf-8") as stream:
            state = json.load(stream)
    except ValueError as exc:
        raise LeaderError("corrupt leader session registry; refusing to reset it") from exc
    if not isinstance(state, dict) or type(state.get("schema_version")) is not int \
            or state.get("schema_version") != SCHEMA_VERSION:
        raise LeaderError("invalid leader session registry; refusing to reset it")
    if type(state.get("lifetime_calls")) is not int or state["lifetime_calls"] < 0:
        raise LeaderError("invalid leader session registry; refusing to reset it")
    session = state.get("session")
    if session is not None:
        if (not isinstance(session, dict) or not isinstance(session.get("steps"), dict)
                or not isinstance(session.get("anon"), dict) or not isinstance(session.get("finish"), dict)
                or not isinstance(session.get("compat"), dict) or not isinstance(session.get("sid"), str)):
            raise LeaderError("invalid leader session registry; refusing to reset it")
        try:
            validate_sid(session["sid"])
            validate_compat(session["compat"])
        except SessionError as exc:
            raise LeaderError("invalid leader session registry; refusing to reset it") from exc
        for key in ("steps", "finish", "anon"):
            if not all(isinstance(k, str) and type(v) is int and v >= 0 for k, v in session[key].items()):
                raise LeaderError("invalid leader session registry; refusing to reset it")
        if type(session.get("context", 0)) is not int or session.get("context", 0) < 0:
            raise LeaderError("invalid leader session registry; refusing to reset it")
    return state


class LeaderRegistry:
    """Retained native leader session for exactly one sprint/worktree.

    ``max_calls``/``context_limit`` are the configured limits of the retained session (cumulative across CLI turns), not
    per process: a new ``opencode run`` that resumes the SID continues the same budget.
    """

    def __init__(self, path, target, max_calls=MAX_CALLS, context_limit=CONTEXT_LIMIT):
        self.target = _target(target)
        if type(max_calls) is not int or max_calls <= 0:
            raise LeaderError("max_calls must be a positive integer")
        if type(context_limit) is not int or context_limit <= 0:
            raise LeaderError("context_limit must be a positive integer")
        self.max_calls, self.context_limit = max_calls, context_limit
        self.path = Path(path)
        if self.path.name != "leader-native.json":
            raise LeaderError("the leader registry must be named leader-native.json")
        if self.path.parent.is_symlink():
            raise LeaderError("leader registry directory must not be a symlink")
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)

    def _read(self):
        state = _load(self.path) or _empty(self.target)
        if state.get("target") != self.target:
            raise LeaderError("leader session registry belongs to another target")
        return state

    def _write(self, state):
        fd, tmp = tempfile.mkstemp(prefix=".leader-", dir=self.path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(state, stream, sort_keys=True, allow_nan=False)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self.path)
            dir_fd = os.open(self.path.parent, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    @contextmanager
    def _locked(self, exclusive=True):
        fd = os.open(str(self.path) + ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
            yield
        finally:
            os.close(fd)

    def plan(self, compat, exists=None):
        """``{"action": "resume"|"fresh", "sid", "args", "reason"}``; a wake decision changes nothing."""
        compat = _compat(compat)
        with self._locked(exclusive=False):
            state = self._read()
            session = state["session"]
            if not session:
                return self._fresh("unbound")
            if session["compat"] != compat:
                return self._fresh("incompatible")
            if exists is not None and not exists(session["sid"]):
                return self._fresh("missing")
            if session_calls(session) >= self.max_calls:
                return self._fresh("calls")
            if session.get("context", 0) >= self.context_limit:
                return self._fresh("context")
            sid = session["sid"]
            return {"action": "resume", "sid": sid, "args": ["--session", sid], "reason": None}

    @staticmethod
    def _fresh(reason):
        return {"action": "fresh", "sid": None, "args": [], "reason": reason}

    def bind(self, sid, compat, events=()):
        """Record the native session a fresh CLI turn opened (idempotent for the same SID and route)."""
        sid, compat = _sid(sid), _compat(compat)
        events = list(events)
        with self._locked():
            state = self._read()
            session = state["session"]
            if session and session["sid"] == sid:
                if session["compat"] != compat:
                    raise LeaderError("the same native session cannot change its compat identity")
                before = session_calls(session)
                account_session(session, "bind", events)
                state["lifetime_calls"] += session_calls(session) - before
            else:
                session = {"sid": sid, "compat": compat, "steps": {}, "finish": {}, "anon": {}, "context": 0}
                account_session(session, "bind", events)
                session["context"] = _context(events)
                state["session"] = session
                state["lifetime_calls"] += session_calls(session)
            self._write(state)

    def record_turn(self, turn_id, sid, events):
        """Account one finished CLI turn of the retained session (idempotent; a re-read log may grow)."""
        turn_id, sid = _turn(turn_id), _sid(sid)
        events = list(events)
        with self._locked():
            state = self._read()
            session = state["session"]
            if not session:
                raise LeaderError("no retained leader session; a turn cannot bind one")
            if session["sid"] != sid:
                raise LeaderError("turn does not belong to the retained leader session")
            before = session_calls(session)
            account_session(session, turn_id, events)
            state["lifetime_calls"] += session_calls(session) - before
            session["context"] = max(session.get("context", 0), _context(events))
            self._write(state)

    def forget(self):
        """Release the native identity (renewal); the next wake opens a fresh session and oc_sweep may delete the old one."""
        with self._locked():
            state = self._read()
            state["session"] = None
            self._write(state)

    def usage(self):
        with self._locked(exclusive=False):
            state = self._read()
        session = state["session"]
        return {"sid": (session or {}).get("sid"), "calls": session_calls(session) if session else 0,
                "context": (session or {}).get("context", 0), "lifetime_calls": state["lifetime_calls"]}

    def retained_ids(self):
        with self._locked(exclusive=False):
            state = self._read()
        return [state["session"]["sid"]] if state["session"] else []
