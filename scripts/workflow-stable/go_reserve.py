"""Account-wide Go worker reservations. No prompt, token or API credential is persisted."""
from datetime import datetime
import fcntl
import json
import math
import os
from pathlib import Path
import tempfile
import uuid


class Reserved(ValueError):
    pass


def number(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError('invalid Go quota measurement')
    return value


def request_bound(model):
    """Weekly percentage upper bound, using the full context/output limits and the least generous eligible plan."""
    limits, cost = model['limit'], model['cost']
    text = cost['text']
    multiplier = math.prod(max(1, number(m['factor'])) for m in cost.get('multipliers', []))
    monthly = min(number(v) for v in model['go']['monthly_usage'].values())
    if not monthly:
        raise ValueError('Go model has no monthly allowance')
    bound = (number(limits['context']) * number(text['input']['price'])
             + number(limits['output']) * number(text['output']['price'])) / 1_000_000
    return bound * multiplier / monthly * 200  # the weekly limit is half the monthly allowance


class Budget:
    def __init__(self, file):
        self.file = Path(file)
        self.file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)

    def _change(self, operation):
        lock = os.open(str(self.file) + '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                fd = os.open(self.file, os.O_RDONLY | os.O_NOFOLLOW)
                with os.fdopen(fd) as source:
                    state = json.load(source)
            except FileNotFoundError:
                state = {}
            error = None
            try:
                result = operation(state)
            except Reserved as exc:
                result, error = None, exc
            fd, temp = tempfile.mkstemp(dir=self.file.parent)
            try:
                with os.fdopen(fd, 'w') as target:
                    json.dump(state, target, allow_nan=False)
                    target.flush()
                    os.fsync(target.fileno())
                os.replace(temp, self.file)
            finally:
                if os.path.exists(temp): os.unlink(temp)
            if error is not None:
                raise error
            return result
        finally:
            os.close(lock)

    def reserve(self, meter, bound):
        if not isinstance(meter, dict): raise ValueError('missing Go weekly quota')
        percent = number(meter['percent']) if 'percent' in meter else number(None)
        reset = meter.get('resetsAt')
        if percent > 100 or not isinstance(reset, str) or not reset:
            raise ValueError('invalid Go weekly quota')
        reset_at = datetime.fromisoformat(reset.replace('Z', '+00:00')).timestamp()
        bound = number(bound)
        if not bound: raise ValueError('missing request quota bound')
        def apply(state):
            if state.get('reset') != reset:
                if state.get('reset') and datetime.fromisoformat(state['reset'].replace('Z', '+00:00')).timestamp() > reset_at:
                    raise ValueError('stale Go quota window')
                pending = state.get('pending', {})  # requests already in flight may be billed in the new week
                state.clear()
                state.update(reset=reset, upper=min(100, percent + 1), spent=0, pending=pending)
            # The API reports integer percentages. Charge a one-point safety margin, and keep local costs
            # when usage metering lags a completed stream. Reservations for crashed streams remain charged.
            upper = max(min(100, percent + 1), state['upper'])
            state['upper'] = upper
            if meter.get('status') != 'ok' or upper + sum(state['pending'].values()) + bound > 90:
                raise Reserved('WFC_LEADER_RESERVE: Go weekly capacity is reserved for the leader')
            key = uuid.uuid4().hex
            state['pending'][key] = bound
            return key
        return self._change(apply)

    def finish(self, key, actual=None):
        def apply(state):
            bound = state.get('pending', {}).pop(key, None)
            if bound is None: return
            amount = bound if actual is None else number(actual)
            state['spent'] += amount
            state['upper'] += amount
            if amount > bound:
                state['upper'] = 100  # metadata was not a valid upper bound: deny further workers this week
        self._change(apply)
