"""Atomic, process-locked workflow facts and per-event decision acknowledgements."""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import tempfile
import uuid


class Conflict(ValueError):
    pass


class Store:
    def __init__(self, directory):
        self.directory = Path(directory)
        if self.directory.is_symlink():
            raise ValueError("state directory must not be a symlink")
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = self.directory / "state.json"

    @contextmanager
    def _lock(self, exclusive=True):
        fd = os.open(self.directory / ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
            yield
        finally:
            os.close(fd)

    def _read(self):
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return {"schema_version": 1, "revision": 0, "events": {}, "decisions": {}}
        except OSError as exc:
            raise ValueError("cannot safely read workflow state") from exc
        with os.fdopen(fd, encoding="utf-8") as stream:
            state = json.load(stream)
        if (not isinstance(state, dict) or state.get("schema_version") != 1
                or type(state.get("revision")) is not int or state["revision"] < 0
                or not isinstance(state.get("events"), dict)
                or not isinstance(state.get("decisions"), dict)):
            raise ValueError("invalid workflow state; refusing to reset it")
        return state

    def _write(self, state):
        state["revision"] += 1
        fd, tmp = tempfile.mkstemp(prefix=".state-", dir=self.directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(state, stream, ensure_ascii=False, allow_nan=False)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self.path)
            directory_fd = os.open(self.directory, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def read(self):
        with self._lock(False):
            return self._read()

    def event(self, event_id, payload):
        if not isinstance(event_id, str) or not event_id or len(event_id) > 200:
            raise ValueError("invalid event identity")
        # Canonical round trip rejects unserializable input before changing state.
        payload = json.loads(json.dumps(payload, sort_keys=True, allow_nan=False))
        with self._lock():
            state = self._read()
            existing = state["events"].get(event_id)
            if existing:
                if existing["payload"] != payload:
                    raise Conflict("event identity was reused with different facts")
                return existing
            record = {"payload": payload, "status": "pending"}
            state["events"][event_id] = record
            self._write(state)
            return record

    def decide(self, event_id, revision, action, allowed):
        with self._lock():
            state = self._read()
            event = state["events"].get(event_id)
            if not event or event["status"] != "pending":
                raise Conflict("event is missing or no longer pending")
            if state["revision"] != revision:
                raise Conflict("stale state revision")
            if not isinstance(action, str) or action not in allowed:
                raise Conflict("action is not in the validated legal set")
            if event.get("decision_id"):
                raise Conflict("event already has an execution intent; reconcile it")
            decision = {"id": uuid.uuid4().hex, "event_id": event_id,
                        "state_revision": revision, "action": action}
            state["decisions"][decision["id"]] = decision
            event["decision_id"] = decision["id"]
            self._write(state)
            return decision

    def ack(self, event_id, decision_id):
        with self._lock():
            state = self._read()
            event = state["events"].get(event_id)
            if not event or event.get("decision_id") != decision_id:
                raise Conflict("acknowledgement does not match this event's intent")
            if event["status"] != "acked":
                event["status"] = "acked"
                self._write(state)
            return state
