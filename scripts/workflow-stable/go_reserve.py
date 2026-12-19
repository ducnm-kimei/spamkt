"""Account-wide Go worker reservations. No prompt, token or API credential is persisted."""
from datetime import datetime, timezone
import fcntl
import json
import math
import os
from pathlib import Path
import tempfile
import time
import uuid


class Reserved(ValueError):
    pass


def worker_cap():
    """Percent of every Go meter (5-hour rolling, weekly) that workers may use; the rest is kept for the leader.
    WFC_GO_RESERVE_PCT (default 10, owner 18/12/2026) is the share kept back, so workers stop at 100 - 10 = 90."""
    raw = os.environ.get('WFC_GO_RESERVE_PCT', '10')
    try:
        keep = float(raw)
    except ValueError:
        keep = 10.0
    if not math.isfinite(keep):
        keep = 10.0
    return 100 - min(max(keep, 10.0), 90.0)   # never below the owner's 10%: a larger share can be kept, not a smaller one


def number(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError('invalid Go quota measurement')
    return value


def request_bound(model):
    """Weekly percentage upper bound, using the full context/output limits and the least generous eligible plan."""
    limits, cost = model['limit'], model['cost']
    text = cost['text']
    if (set(cost) - {'text', 'multipliers'} or set(text) - {'input', 'output'}
            or set(text['input']) - {'price', 'cache'} or set(text['output']) - {'price'}):
        raise ValueError('Go pricing schema has no validated request upper bound')
    multiplier = math.prod(max(1, number(m['factor'])) for m in cost.get('multipliers', []))
    monthly = min(number(v) for v in model['go']['monthly_usage'].values())
    if not monthly:
        raise ValueError('Go model has no monthly allowance')
    input_price = max([number(text['input']['price'])] + [number(v) for v in text['input'].get('cache', {}).values()])
    bound = (number(limits['context']) * input_price
             + number(limits['output']) * number(text['output']['price'])) / 1_000_000
    return bound * multiplier / monthly * 200  # the weekly limit is half the monthly allowance


class Budget:
    def __init__(self, file, clock=time.time):
        self.clock = clock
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

    def reserve(self, meter, bound, rolling=None):
        if not isinstance(meter, dict): raise ValueError('missing Go weekly quota')
        percent = number(meter['percent']) if 'percent' in meter else number(None)
        reset = meter.get('resetsAt')
        if percent > 100 or not isinstance(reset, str) or not reset:
            raise ValueError('invalid Go weekly quota')
        reset_date = datetime.fromisoformat(reset.replace('Z', '+00:00'))
        if reset_date.tzinfo is None: raise ValueError('Go quota reset must include timezone')
        reset_at = reset_date.timestamp()
        reset = reset_date.astimezone(timezone.utc).isoformat()
        bound = number(bound)
        if not bound: raise ValueError('missing request quota bound')
        cap = worker_cap()
        if rolling is not None:
            # 5-hour window: the API reports whole percents, charge the same one-point margin. No local bound is added because the
            # window's size in Go cost is not published; the meter itself is re-read before every worker request.
            if not isinstance(rolling, dict) or 'percent' not in rolling: raise ValueError('missing Go 5-hour quota')
            if rolling.get('status') != 'ok' or min(100, number(rolling['percent']) + 1) > cap:
                raise Reserved('WFC_LEADER_RESERVE: Go 5-hour capacity is reserved for the leader')
        def apply(state):
            previous = datetime.fromisoformat(state['reset'].replace('Z', '+00:00')).timestamp() if state.get('reset') else None
            if previous != reset_at:
                if previous is not None and previous > reset_at:
                    raise ValueError('stale Go quota window')
                next_week = previous is not None and reset_at - previous <= 7 * 24 * 3600
                carried = state.get('after_reset', 0) if next_week else 0
                crossing = state.get('pending', {}) if next_week else {}
                state.clear()
                # Carry requests for one window and keep their IDs so completion can release unused budget.
                state.update(reset=reset, meter_upper=0, spent=carried, pending={}, crossing=crossing)
            # The API reports integer percentages. Charge a one-point safety margin, and keep local costs
            # when usage metering lags a completed stream. Reservations for crashed streams remain charged.
            # A newer meter can include leader spend while our own completed worker charges are still
            # unreported. Count both until the reset, even if the meter already includes some charges.
            state['meter_upper'] = max(min(100, percent + 1), state.get('meter_upper', state.get('upper', 0)))
            committed = state['meter_upper'] + state['spent']
            reserved = sum(state['pending'].values()) + sum(state.get('crossing', {}).values())
            if meter.get('status') != 'ok' or committed + reserved + bound > cap:
                raise Reserved('WFC_LEADER_RESERVE: Go weekly capacity is reserved for the leader')
            key = uuid.uuid4().hex
            state['pending'][key] = bound
            return key
        return self._change(apply)

    def finish(self, key, actual=None):
        def apply(state):
            bound = state.get('pending', {}).pop(key, None)
            if bound is None:
                bound = state.get('crossing', {}).pop(key, None)
            if bound is None: return
            amount = bound if actual is None else number(actual)
            state['spent'] += amount
            reset_at = datetime.fromisoformat(state['reset'].replace('Z', '+00:00')).timestamp()
            if self.clock() >= reset_at:
                state['after_reset'] = state.get('after_reset', 0) + amount
            if amount > bound:
                state['meter_upper'] = 100  # metadata underestimated the charge: stop worker admission
        self._change(apply)
