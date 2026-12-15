"""Runner/lane ownership bridge: results reach Jev before any legacy model turn."""
from pathlib import Path
import re
import subprocess
import time

from .controller import Controller
from .engine import settings
from .runtime import Runtime
from .artifacts import read_json, write_json
from .context import reference, digest
from .routing import policy_hash


def ingest_leader(controller, lines):
    """Per-line acknowledgements: a normal SLOT can never swallow a mixed FIX."""
    from . import ledger
    with controller.store._lock():
        state = controller.store._read()
        if state['manifest']['kind'] != 'sprint':
            raise ValueError('leader callback requires sprint identity')
        known = {t['id'] for t in state['manifest']['tasks']}
        current = sorted(set(line.strip() for line in lines if line.strip()))
        previous = set(state.get('leader_lines', []))
        generations = state.setdefault('leader_generations', {})
        changed = current != state.get('leader_lines', [])
        for line in current:
            if len(line) > 1000:
                raise ValueError('oversized leader event')
            if line not in previous:
                generations[line] = generations.get(line, 0)+1
            event_id = policy_hash({'target': state['manifest']['target'], 'line': line, 'generation': generations[line]})
            if event_id in state['events']:
                continue
            kind = line.split()[0]
            ids = set(re.findall(r'S\d+-\d+[a-z]?', line))
            normal = (kind in ('SLOT', 'PLAN') and bool(ids) and ids <= known)
            if kind == 'DONE' and ids:
                normal = all(state['jobs'].get(t+':task_done', {}).get('status') == 'done' for t in ids)
            if kind == 'GATE':
                normal = all(j['status'] == 'done' for j in state['jobs'].values() if j['kind'] == 'task_done')
            state['events'][event_id] = {'payload': {'target': state['manifest']['target'], 'line': line},
                                         'status': 'acked' if normal else 'pending'}
            if not normal:
                ledger.open_case(state, 'leader event requires judgment: '+kind,
                                 {'event_id': event_id, 'line': line}, controller.clock())
            changed = True
        state['leader_lines'] = current
        if changed:
            controller.store._write(state)


def inherit(root, target, parent_directory, spawn_run_id):
    """Only a commissioned, authorized spawn can install a lane's explicit config/plan."""
    root, parent_directory = Path(root).resolve(), Path(parent_directory).resolve()
    state = read_json(parent_directory/'state.json')
    m = state['manifest']
    parent_root = parent_directory.parents[2]
    if (m['kind'] != 'sprint' or not m['execution_authorized']
            or parent_directory != parent_root/'.cook2'/m['target']/'jev'
            or settings(parent_directory)['mode'] != 'active'
            or 'leader' not in settings(parent_directory).get('scopes', [])):
        raise ValueError('lane requires an explicitly active authorized parent')
    spawn = state['jobs'].get(target+':spawn', {})
    if spawn.get('run_id') != spawn_run_id or spawn.get('status') not in ('starting', 'running', 'done'):
        raise ValueError('lane inheritance does not match the exact parent spawn run')
    checked = state['jobs'].get(target+':plan_check', {})
    planned = state['jobs'].get(target+':plan', {}).get('receipt', {})
    if (checked.get('status') != 'done' or checked.get('receipt', {}).get('plan_sha256') != planned.get('plan_sha256')
            or 'plan_ref' not in planned):
        raise ValueError('lane inheritance needs exact checked immutable plan evidence')
    prepared = read_json(reference(parent_root, planned['plan_ref']))
    if policy_hash(prepared) != planned['plan_sha256'] or prepared['manifest']['target'] != target:
        raise ValueError('prepared lane plan identity/hash mismatch')
    # A source path is controller-selected, never inferred from arbitrary model argv.
    directory = root/'.cook2'/target/'jev'
    origin = {'parent_directory': str(parent_directory), 'parent_target': m['target'], 'spawn_run_id': spawn_run_id}
    if (directory/'state.json').exists():
        child = Controller(root, directory).read()
        if child.get('parent_origin') != origin:
            raise ValueError('existing child belongs to another spawn; no overwrite')
        return child
    for ref in prepared['artifacts'].values():
        source = reference(parent_root, ref)
        dest = root/ref['path']
        if dest.is_symlink() or not dest.resolve().is_relative_to(root):
            raise ValueError('unsafe inherited artifact destination')
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            with dest.open('xb') as stream:
                stream.write(source.read_bytes())
        except FileExistsError:
            if digest(dest.read_bytes()) != ref['sha256']:
                raise ValueError('conflicting inherited content')
    # Compatibility projection for a lane whose phase scope remains off, and for
    # a later rollback to ordinary wfcoc. Existing divergent work is never replaced.
    for name, ref in prepared['artifacts'].items():
        dest = directory.parent/name
        dest.parent.mkdir(parents=True, exist_ok=True)
        data = reference(parent_root, ref).read_bytes()
        if dest.is_symlink() or not dest.resolve().is_relative_to(root):
            raise ValueError('unsafe legacy plan projection')
        try:
            with dest.open('xb') as stream:
                stream.write(data)
        except FileExistsError:
            if dest.read_bytes() != data:
                raise ValueError('existing lane plan differs from commissioned content')
    task_manifest = {**prepared['manifest'], 'execution_authorized': True}
    controller = Controller(root, directory)
    cfg = settings(parent_directory)
    write_json(directory/'config.json', {**cfg, 'scopes': [s for s in cfg['scopes'] if s in ('phase', 'model', 'code_model')]})
    task = next(t for t in m['tasks'] if t['id'] == target)
    legacy = directory.parent/'state.json'
    if not legacy.exists():
        write_json(legacy, {'target': target, 'task': target, 'mode': m.get('merge_mode', 'auto'),
                           'complexity': task['complexity'], 'step': 'planned',
                           'phase': task_manifest['phases'][0]['id'],
                           'phases': [p['id'] for p in task_manifest['phases']], 'phase_done': []})
    brief = {'task_id': target, 'goal': reference(parent_root, task['brief']).read_text(),
                                           'allowed_paths': task['footprint'],
                                           'acceptance': [a for p in task_manifest['phases'] for a in p['acceptance']]}
    write_json(directory/'task-brief.json', brief)
    task_state = parent_directory/'task-assessments'/target
    if (task_state/'task-brief.json').exists():
        if read_json(task_state/'task-brief.json') != brief:
            raise ValueError('parent primary model assessment brief differs from checked lane plan')
        for folder in ('assessments', 'requests'):
            for source in (task_state/folder).rglob('*.json'):
                dest = directory/folder/source.relative_to(task_state/folder)
                write_json(dest, read_json(source))
    controller.register(task_manifest, parent_origin=origin)
    from .production import record_approved
    view = controller.read()
    record_approved(root, target, view['manifest_hash'])   # the lane plan the leader authorized, recorded outside the worktree
    return view


class Runner:
    def __init__(self, root, target, directory=None, runtime=None):
        self.root, self.target = Path(root).resolve(), target
        self.directory = Path(directory) if directory else self.root/'.cook2'/target/'jev'
        self.runtime = runtime

    def step(self, wait=0, probe=False):
        from . import production
        cfg = settings(self.directory)
        if not (self.directory/'state.json').exists():
            if production.trial_registered(self.directory):
                return self._trial_halt('trial_unregistered')
            return {'ownership': 'legacy', 'status': 'unregistered'}
        controller = self.runtime.controller if self.runtime else Controller(self.root, self.directory)
        view = controller.read()
        if not view.get('manifest'):
            # Durable availability facts (model-only/shadow Jev) share the Store but register no workflow: that is
            # not controller ownership. A registered manifest for another target still fails closed below.
            if production.trial_registered(self.directory):
                return self._trial_halt('trial_unregistered')
            return {'ownership': 'legacy', 'status': 'unregistered'}
        if view['manifest'].get('target') != self.target:
            raise ValueError('callback target differs from registered workflow')
        if self.directory.resolve() != self.root/'.cook2'/self.target/'jev':
            raise ValueError('callback state must belong to exact target worktree')
        if not probe and (self.directory.parent/'runner/native-question.json').exists():
            from .quota_ui import step
            try:
                native_question = step(controller)
                if native_question:
                    return native_question
            except (OSError, ValueError, KeyError, TypeError) as exc:
                return {'ownership': 'controller', 'status': 'quota_question_error',
                        'attention': {'id': 'quota-cleanup:' + self.target, 'detail': str(exc)}}
            view = controller.read()
        planning = any(j['kind'] in ('brainstorm', 'plan', 'plan_check') and j['status'] != 'done'
                       for j in view['jobs'].values())
        scope = 'phase' if view['manifest']['kind'] == 'task' else ('planning_return' if planning else 'leader')
        active = cfg['mode'] == 'active' and scope in cfg.get('scopes', [])
        flow = self.directory.parent/'flow'
        active = active and flow.exists() and flow.read_text().strip() == 'wfcoc'
        inflight = [j for j in view['jobs'].values() if j['status'] in ('starting', 'running')]
        native = None
        if (self.directory/'sessions').is_dir():
            from .sessions import SessionRegistry
            native = SessionRegistry(self.directory/'sessions', self.target).active_episode()
        paused = (self.directory/'jobs/draining').exists()
        native_status = None
        if native:
            from .jobs import Supervisor
            native_status = Supervisor(self.root, self.directory/'coordinator-jobs').status(native['wake_id'])
        native_inflight = native_status and native_status['state'] in ('submitted', 'running', 'reconciliation_required')
        if not active and not inflight and not paused and not native_inflight:
            if native_status and native_status['state'] == 'completed':
                from .coordinator import reconcile
                reconcile(self.root, self.directory, native['wake_id'])
            handed = cfg.get('handed_back') or {}
            if handed.get('at') and not handed.get('written') and view['manifest']['kind'] == 'task':
                return self._finish_handback(controller)   # the drain after a handback is over: notes from final facts
            if production.trial_registered(self.directory, view):
                # A trial never hands over to the production coordinator (it would publish to dev and mark dev done):
                # inactive/off/removed scope or drained stays a controller-owned stop until the owner reactivates it.
                return self._trial_halt('trial_inactive', view)
            return {'ownership': 'legacy', 'status': cfg['mode']}
        from .quota import REASON
        if (active and not paused and view.get('case')
                and (view['manifest']['kind'] == 'sprint' or view['case']['reason'] == REASON)):
            # A genuine exception returns to the same leader only after honoring
            # stop/rollback. Deliver the targeted case before its CAS directive.
            if view['case']['reason'] == REASON:
                return self._quota_question(controller, view['case'], probe)
            controller.choose()
            return {'ownership': 'legacy', 'status': 'needs_leader_decision', 'case_id': view['case']['id']}
        if (active and not planning and not view['manifest']['execution_authorized'] and not inflight and not paused
                and production.trial_registered(self.directory, view)):
            return self._trial_halt('trial_awaiting_authorization', view)  # the plan-ready leader turn is not for a trial
        if active and not planning and not view['manifest']['execution_authorized'] and not inflight and not paused:
            # Existing aggregate plan-ready leader turn, not a new per-transition approval.
            return {'ownership': 'legacy', 'status': 'planning_barrier',
                    'authorization_hash': Controller._authorization_hash(view)
                    if view['manifest']['kind'] == 'sprint' else view['manifest_hash']}
        if (active and not paused and view['manifest']['kind'] == 'task' and view['manifest']['execution_authorized']
                and view.get('status') != 'escalated'):
            try:
                production.ensure_auto_grant(self.root, self.directory, view)  # legacy-equivalent publication authority
            except ValueError as exc:
                # The plan cannot be published by Jev (e.g. it reaches protected workflow code): the legacy leader does it.
                handed = self._handback(controller, 'no automatic publication grant: %s' % exc)
                if handed:
                    return handed
        if probe:
            return {'ownership': 'controller', 'status':
                    'done' if active and not paused and view['status'] == 'done' else 'owned', **self._trial_marker(controller)}
        runtime = self.runtime or Runtime(self.root, self.directory, controller=controller)
        if paused:
            return {'ownership': 'controller', 'status': 'paused'}
        if not active:
            # Adopt running effects on rollback; never start a submitted intent/new job.
            for job in inflight:
                status = runtime.supervisor.status(job['run_id'])
                if status['state'] == 'absent':
                    controller.complete(job['id'], job['run_id'], {'outcome': 'blocked',
                        'reason': 'Jev disabled before job submission; no side effect was started'})
                if status['state'] == 'submitted':
                    status = runtime.supervisor.stop(job['run_id'])
                if status['state'] in ('completed', 'reconciliation_required'):
                    runtime._launch(view, job, 0)
            if native_status and native_status['state'] == 'submitted':
                from .jobs import Supervisor
                Supervisor(self.root, self.directory/'coordinator-jobs').stop(native['wake_id'])
            return {'ownership': 'controller', 'status': 'draining'}
        controller._park_resolved(view)
        if view['manifest']['kind'] == 'sprint':
            self._poll_leader(controller)
            if controller.read().get('case'):
                controller.choose()  # deliver one targeted case, never bulk-ack the batch
                return {'ownership': 'legacy', 'status': 'needs_leader_decision'}
        if view['manifest']['kind'] == 'sprint' and (self.directory/'hold-sprint-gate').exists():
            ready = controller.read().get('ready', [])
            if any(name.endswith(':sprint_gate') for name in ready):
                # A partial commission (jev-commission.py) finished its tasks: the sprint gate must not close a sprint
                # whose other tasks are still open. Idle here and tell the owner once.
                return {'ownership': 'controller', 'status': 'held_before_sprint_gate',
                        'attention': {'id': 'hold-sprint-gate:%s' % view['manifest_hash'][:12],
                                      'detail': 'Jev finished the commissioned tasks of %s (%s); the sprint gate is held '
                                                'because the commission was partial' % (
                                                    self.target, ', '.join(t['id'] for t in view['manifest']['tasks']))}}
        result = runtime.tick(wait)
        if result['status'] == 'needs_task_decision':
            case = controller.read()['case']
            if case and case['reason'] == REASON:
                return self._quota_question(controller, case)
            # Owner-level boundaries (no grant; trial finish) have nothing the paid coordinator could repair.
            if (case['reason'].startswith('publication authorization required:')
                    or case.get('evidence', {}).get('receipt', {}).get('boundary') == 'trial_finish_unsupported'):
                return self._handback(controller, case['reason']) or {'ownership': 'controller', **result}
            from .coordinator import wake, apply_directive, halt_failed_wake, TURN_OK
            native = wake(self.root, self.directory, wait)
            if native.get('outcome') == 'succeeded':
                apply_directive(self.root, self.directory, native)
            elif native.get('status') == 'native_route_changed':
                detail = 'A staged coordinator wake lost quota eligibility before starting. Resolve the task case with the current routes.'
                return {'ownership': 'controller', 'status': 'native_route_changed', 'native': native,
                        'attention': {'id': 'native-route:' + native['wake_id'], 'detail': detail}}
            elif native.get('status') == 'completed' and native.get('outcome') not in TURN_OK:
                halt_failed_wake(self.root, self.directory, native)   # terminal: escalate, never the same wake again
                return self._halted(controller)
            elif native.get('status') == 'reconciliation_required':
                # Unknown outcome of a vanished worker: never executed again automatically, never guessed to be a failure.
                return {'ownership': 'controller', 'status': 'native_reconciliation_required', 'native': native,
                        'attention': {'id': 'native-reconcile:' + native['wake_id'],
                                      'detail': 'native coordinator turn %s has an unknown outcome (its worker vanished); '
                                                'it is not relaunched: reconcile it, then resolve the case' % native['wake_id']}}
            return {'ownership': 'controller', 'status': 'waiting_task_decision', 'native': native}
        if result['status'] == 'escalated':
            return self._halted(controller)
        if result['status'] == 'done':
            self._done(controller)
        return {'ownership': 'controller', **result, **self._trial_marker(controller)}

    def _quota_question(self, controller, case, probe=False):
        if probe:
            return {'ownership': 'controller', 'status': 'quota_model_choice', 'case_id': case['id']}
        controller.choose()
        from .quota_ui import step
        try:
            return step(controller) or {'ownership': 'controller', 'status': 'owned'}
        except (OSError, ValueError, KeyError, TypeError) as exc:
            return {'ownership': 'controller', 'status': 'quota_question_error',
                    'attention': {'id': 'quota-question:' + case['id'],
                                  'detail': 'Không mở/nhận được bảng chọn model: ' + str(exc)}}

    def _handback(self, controller, detail):
        """Production escalation of a TASK returns it to the legacy leader (owner decision 14/12/2026, CLAUDE.md auto rule:
        take the safer option, record it, never wait). Jev is switched off for this task first; running effects then drain
        through the ordinary rollback path (never relaunched) and only once nothing runs is the legacy state.json brought to
        the first unmerged phase and handoff-notes.md written (_finish_handback), so the leader never redoes a merged phase
        or opens a duplicate PR. None for a trial (it never leaves the controller) and for a sprint manifest (a sprint case
        keeps the notified controller halt: its lanes and their spawn runs stay bound to it)."""
        from . import production
        view = controller.read()
        if production.trial_registered(self.directory, view) or view['manifest']['kind'] != 'task':
            return None
        case_id = view.get('escalated') or (view.get('case') or {}).get('id')
        reason = next((c.get('reason') for c in view.get('cases', []) if c.get('id') == case_id), None) or detail
        config = self.directory/'config.json'
        cfg = read_json(config) if config.exists() else {'schema_version': 1, 'scopes': []}
        prior = cfg.get('handed_back') or {}
        if not prior.get('at') or prior.get('case_id') != case_id or cfg.get('mode') != 'off':
            write_json(config, {**cfg, 'mode': 'off', 'handed_back': {'case_id': case_id, 'at': time.time(),
                                                                       'reason': reason, 'detail': detail}})
        if any(j['status'] in ('starting', 'running') for j in view['jobs'].values()):
            return {'ownership': 'controller', 'status': 'draining', 'case_id': case_id,
                    'attention': self._handback_attention(read_json(config)['handed_back'])}
        return self._finish_handback(controller)

    @staticmethod
    def _handback_attention(handed):
        return {'id': 'handback:%s' % handed.get('case_id'),
                'detail': '%s; task returned to the legacy leader (case reason: %s)' % (handed.get('detail'),
                                                                                      handed.get('reason'))}

    def _finish_handback(self, controller):
        """After the drain: sync the legacy state from the FINAL job facts and write the notes, once."""
        view = controller.read()
        config = self.directory/'config.json'
        cfg = read_json(config)
        handed = cfg['handed_back']
        merged, current = [], None
        for phase in view['manifest']['phases']:
            jobs = {k: view['jobs'].get(phase['id'] + ':' + k, {}) for k in ('ship', 'finish')}
            if jobs['finish'].get('status') == 'done':
                merged.append(phase['id'])
                continue
            current = (phase, (jobs['ship'].get('receipt') or {}).get('pr') if jobs['ship'].get('status') == 'done' else None)
            break
        legacy_file = self.directory.parent/'state.json'
        legacy = read_json(legacy_file) if legacy_file.exists() else {'target': self.target, 'task': self.target}
        if current:
            phase, pr = current
            legacy.update(phase=phase['id'], branch=phase['branch'], pr=pr, step='pr_open' if pr else 'planned')
        else:
            last = view['manifest']['phases'][-1]
            legacy.update(phase=last['id'], branch=last['branch'], step='merged')
        legacy.update(phases=[p['id'] for p in view['manifest']['phases']],
                      updated_at=time.strftime('%Y-%m-%dT%H:%M:%S%z'),
                      jev_handback={'case_id': handed.get('case_id'), 'reason': handed.get('reason'), 'merged': merged})
        write_json(legacy_file, legacy)
        if current and current[1]:
            doing = '%s, PR #%s đang mở (đừng mở PR mới, làm tiếp trên PR này)' % (current[0]['id'], current[1])
        elif current:
            doing = '%s, chưa có PR (nhánh %s có thể đã có commit của writer)' % (current[0]['id'], current[0]['branch'])
        else:
            doing = 'mọi phase đã merge; còn cổng task'
        lines = ['# Jev trả task %s về leader' % self.target, '',
                 '- Lý do: Jev escalate ca %s: %s' % (handed.get('case_id'), handed.get('reason')),
                 '- Chi tiết: %s' % handed.get('detail'),
                 '- Phase đã merge qua Jev: %s' % (', '.join(merged) or 'chưa có'),
                 '- Phase đang làm: %s' % doing,
                 '- Kế hoạch và prompt đã duyệt: %s' % view.get('active_plan', {}).get('plan', {}).get(
                     'path', '.cook2/%s/plan.md' % self.target),
                 '- Chi tiết Jev: %s/state.json (cases, jobs, receipts)' % self.directory.relative_to(self.root),
                 '',
                 'Việc của leader: xử lý nguyên nhân trên rồi làm tiếp theo luồng thường (state.json đã ở đúng phase/bước). '
                 'Theo luật auto: chọn phương án an toàn hơn, ghi quyết định vào OWNER-REPORT.md và gắn nhãn '
                 'owner-spot-check cho PR của phase này. Jev đã tắt cho task này, không tự bật lại.', '']
        (self.directory.parent/'handoff-notes.md').write_text('\n'.join(lines), encoding='utf-8')
        write_json(config, {**cfg, 'handed_back': {**handed, 'written': True}})
        return {'ownership': 'legacy', 'status': 'handed_back', 'case_id': handed.get('case_id'),
                'attention': self._handback_attention(handed)}

    def report_handback_done(self):
        """A lane the legacy leader finished after a handback reports its green task gate to the parent sprint, exactly as
        _done does for a Jev-finished lane (the parent would otherwise count the lane as running forever)."""
        view = Controller(self.root, self.directory).read()
        origin = view.get('parent_origin')
        cfg = read_json(self.directory/'config.json') if (self.directory/'config.json').exists() else {}
        summary = self.directory.parent/'task-gate.json'
        if not origin or not (cfg.get('handed_back') or {}).get('written') or not summary.exists():
            return {'reported': False}
        facts = read_json(summary)
        if facts.get('ok') is not True or not isinstance(facts.get('sha'), str):
            return {'reported': False, 'reason': 'task gate is not green'}
        Controller(Path(origin['parent_directory']).parents[2], origin['parent_directory']).complete_task(
            self.target, origin['spawn_run_id'], {'task_gate_passed': True, 'evidence': {
                'merged_head_sha': facts['sha'], 'gate_log_sha256': digest(summary.read_bytes())}})
        return {'reported': True}

    def _halted(self, controller):
        """Controller-owned halt of an escalated case: the runner keeps its claim and idles, but the owner is told (once).
        Production returns the task to the legacy leader instead (_handback); only a trial halts."""
        from .coordinator import halt_record
        view = controller.read()
        case_id = view.get('escalated')
        found = halt_record(self.directory, case_id) if case_id else None
        detail = ('Jev escalated case %s: automation is halted and nothing is retried' % case_id if not found else
                  'Jev escalated case %s: the native coordinator turn %s ended %s (%s%s); automation is halted and nothing '
                  'is retried' % (case_id, found['wake_id'], found['outcome'], found['failure_class'],
                                  ', ' + found['reason'] if found.get('reason') else ''))
        handed = self._handback(controller, detail)
        if handed:
            return handed
        return {'ownership': 'controller', 'status': 'escalated', 'case_id': case_id,
                'attention': {'id': 'escalated:%s' % case_id, 'detail': detail}}

    def _trial_halt(self, status, view=None):
        """Controller-owned stop of a registered trial: the runner keeps its claim and idles (exit 10), never `legacy`.
        A trial that already completed on its candidate branch reports completion (exit 21), never a dev `done`."""
        from . import trial
        done = bool(view and view.get('status') == 'done' and (trial.directory(self.root, self.target)/trial.COMPLETE).exists())
        return {'ownership': 'controller', 'status': 'done' if done else status, 'trial': True}

    def _poll_leader(self, controller):
        helper = self.root/'scripts/workflow-stable/leader-tick.sh'
        if not helper.exists():
            return
        with controller.store._lock():
            state = controller.store._read()
            if time.time()-state.get('leader_polled_at', 0) < 180:
                return
            state['leader_polled_at'] = time.time()
            controller.store._write(state)
        # No --record: fact collection must not create a docs PR as a side effect.
        result = subprocess.run(['bash', str(helper), self.target], cwd=self.root,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        if result.returncode not in (0, 10):
            return
        output = subprocess.check_output(['git', '-C', str(self.root), 'worktree', 'list', '--porcelain'], text=True)
        main = Path(output.splitlines()[0].removeprefix('worktree '))
        file = main/'.cook2/boards'/(self.target+'.events.md')
        if file.exists():
            ingest_leader(controller, file.read_text().splitlines())

    def _trial_marker(self, controller):
        """{'trial': True} for a trial target: the runner then reports trial completion, never `close_lane done`."""
        from . import production
        view = controller.read()
        registered = production.registered(self.directory)
        trial = production.has_trial(view) or bool(registered and production.action_of(registered) == production.TRIAL)
        return {'trial': True} if trial else {}

    def _done(self, controller):
        view = controller.read()
        origin = view.get('parent_origin')
        if not origin and self._trial_marker(controller):
            from . import trial
            gate = view['jobs'][self.target+':task_gate'].get('receipt') or {}
            trial.mark_complete(self.root, self.target, gate.get('head_sha'))
        if origin:
            from . import production
            registered = production.registered(self.directory)
            if (production.has_trial(view) or (registered and production.action_of(registered) == production.TRIAL)):
                raise ValueError('a trial lane cannot report task completion to a production parent')
            gate = view['jobs'][self.target+':task_gate']['receipt']
            Controller(Path(origin['parent_directory']).parents[2], origin['parent_directory']).complete_task(
                self.target, origin['spawn_run_id'], {'task_gate_passed': True, 'evidence': {
                    'merged_head_sha': gate['head_sha'], 'gate_log_sha256': gate['gate_log_sha256']}})
        session_dir = self.directory/'sessions'
        if session_dir.is_dir():
            from .sessions import SessionRegistry
            from .coordinator import cleanup
            registry = SessionRegistry(session_dir, self.target)
            registry.dispose(0, sum(c['status'] in ('open', 'deferred') for c in view.get('cases', [])))
            cleanup(registry)
