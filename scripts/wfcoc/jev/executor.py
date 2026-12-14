"""Fixed production job executor. Workflow data never supplies argv or environment.

Publication is deliberately a separate trusted invocation permission, not implied
by plan approval. A demo's authorization to write cannot authorize ship/merge.
"""
import os
from pathlib import Path
import subprocess

from .artifacts import read_json, write_json
from .context import reference
from .controller import Controller
from .engine import settings
from . import production


class Executor:
    def __init__(self, root, directory, publication_file=None):
        self.root = Path(root).resolve()
        self.directory = Path(directory).resolve()
        self.controller = Controller(self.root, self.directory)
        publication_file = publication_file or production.registered(self.directory)
        self.publication_file = Path(publication_file).absolute() if publication_file else None

    def publication_permission(self, state, phase):
        from .publication import permission
        return permission(self.root, self.publication_file, state, phase)

    def assess(self, role, target, complexity, risk, paths, directory=None, fix_round=0):
        """Resolve with private credentials here, before stripping them from model subprocesses."""
        import router
        from .engine import resolve_run
        directory = Path(directory) if directory else self.directory
        brief = directory/'task-brief.json'
        # The dispatcher runs from self.root, which may be on a different revision from this executor.
        policy = router.load(self.root/'scripts/wfcoc/policy.json')
        area = router.area_of(policy, paths)
        opts = router.parse(['--role', role, '--task', target, '--complexity', complexity, '--risk', risk,
                             '--area', area, '--fix-round', str(fix_round), '--state-dir', str(directory),
                             '--task-brief', str(brief)])
        result = resolve_run(policy, opts)
        return result, area

    def git(self, *args):
        # Never inherit GIT_DIR/GIT_WORK_TREE/GIT_CONFIG_* or shell startup hooks from the launching process.
        result = subprocess.run(['git', '-C', str(self.root), *args], text=True, capture_output=True,
                                env=production.scrubbed_env())
        if result.returncode:
            raise ValueError('git ' + ' '.join(args[:2]) + ' failed (exit %d)' % result.returncode)
        return result.stdout.strip()

    def grant_mode(self):
        """production | trial | demo | None; an unreadable/unknown grant fails the job instead of falling back."""
        return production.action_of(self.publication_file) if self.publication_file else None

    def phase_base(self, state, phase):
        """Base ref a phase branches from and is diffed against. A trial inherits the explicit feature base from its
        validated grant (a plan that never named a base is not re-planned); everything else keeps the approved base."""
        declared = phase.get('base', 'origin/dev')
        if self.grant_mode() != production.TRIAL:
            return declared
        return production.load_grant(self.root, self.publication_file, state)['base_ref']

    def preflight(self):
        # Existing workflow helpers change branches and run Docker. Never execute
        # them in the shared main checkout, or inherit its Compose project.
        if not (self.root / '.git').is_file():
            raise ValueError('executor requires an isolated git worktree')
        if self.git('rev-parse', '--show-toplevel') != str(self.root):
            raise ValueError('isolated git worktree root mismatch')
        if (self.directory.is_symlink() or not self.directory.is_relative_to(self.root / '.cook2')):
            raise ValueError('executor state must belong to this worktree .cook2')
        if not self.root.name.startswith('spamkt-cook2-'):
            target = self.directory.parent.name.lower()
            main_entry = self.git('worktree', 'list', '--porcelain').splitlines()[0]
            main = Path(main_entry.removeprefix('worktree '))
            if (not main_entry.startswith('worktree ') or self.directory != self.root / '.cook2' / self.directory.parent.name / 'jev'
                    or self.root != main.with_name(main.name + '-wfcoc-jev-' + target)):
                raise ValueError('executor requires an isolated git worktree for the exact Jev target')

    def execute(self, job_id, run_id):
        state = self.controller.read()
        job = state.get('jobs', {}).get(job_id)
        if not job or job.get('run_id') != run_id or job['status'] not in ('starting', 'running'):
            raise ValueError('stale/unknown executor job identity')
        cfg = settings(self.directory)
        scope = 'phase' if state['manifest']['kind'] == 'task' else (
            'planning_return' if job['kind'] in ('brainstorm', 'plan', 'plan_check') else 'leader')
        if cfg.get('mode') != 'active' or scope not in cfg.get('scopes', []):
            raise ValueError('executor disabled; active '+scope+' scope required')
        self.preflight()
        manifest = state['manifest']
        if self.root.name.endswith('-wfcoc-jev-' + self.directory.parent.name.lower()) and manifest['target'] != self.directory.parent.name:
            raise ValueError('manifest target does not match the dedicated Jev worktree')
        if manifest['kind'] == 'task' and not manifest['execution_authorized']:
            raise ValueError('authorized task manifest required')
        phase = Controller._phase(state, job)
        target = manifest['target']
        # Remove caller overrides that could replace trusted helpers, skip checks,
        # change provider/model floors, or route to the main Compose project.
        env = {k: v for k, v in production.scrubbed_env().items() if not k.startswith(('COOK2_', 'COOK3_', 'WFC_'))
               and k not in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE')}
        env.update(COOK2_SPRINT=target, COMPOSE_PROJECT_NAME=production.compose_project(target, self.root),
                   WFC_JEV_STATE_DIR=str(self.directory), WFC_JEV_WORKFLOW_STATE_DIR=str(self.directory),
                   WFC_JEV_JOB_ID=job_id, WFC_JEV_JOB_RUN=run_id)
        run = self.directory / 'jobs' / run_id
        kind = job['kind']
        if kind in ('brainstorm', 'plan', 'plan_check', 'spawn'):
            from .planning import execute
            return execute(self, state, job, run, env)
        if kind == 'write':
            if job.get('quota_attempts'):
                env.update(COOK2_RESUME_KIND='continue', COOK2_RESUME=
                           'Continue the current working tree after a quota interruption; preserve existing work.')
            from .review_update import current, before_writer
            update = current(state, phase)
            if update:
                before_writer(self.root, self.directory, state, phase, update, self.publication_file)
            reference(self.root, phase['prompt'])
            for item in phase.get('inputs', []):
                reference(self.root, item)
            base = self.phase_base(state, phase)
            baseline = self.snapshot(base)
            write_json(run / 'baseline.json', baseline)
            # phase.sh invokes the renderer AFTER checkout, immediately before
            # the fresh writer. Neither approved prompt nor live context is overwritten.
            env.update(WFC_COMPLEXITY=phase['complexity'], WFC_RISK=phase['risk'],
                       WFC_FIX_ROUND=str(job['attempts']-1),
                       WFC_JEV_APPROVED_PROMPT=str(self.root/phase['prompt']['path']),
                       WFC_JEV_CONTEXT_STATE=str(self.directory), WFC_JEV_CONTEXT_JOB=job_id,
                       WFC_JEV_CONTEXT_RUN=run_id)
            if (self.directory/'task-brief.json').exists():
                result, area = self.assess('code', target, phase['complexity'], phase['risk'], phase['allowed_paths'],
                                           fix_round=job['attempts']-1)
                env['WFC_JEV_AREA'] = area
                selected = result.get('jev', {})
                if selected.get('assessment'):
                    record = read_json(selected['assessment'])
                    env.update(WFC_JEV_ASSESSMENT=selected['assessment'], WFC_JEV_SCOPE_HASH=record['scope_hash'],
                               WFC_JEV_PROFILE=record['profile_id'])
            from .quota import QuotaExhausted
            try:
                output = self.call(['bash', 'scripts/wfcoc/phase-wfcoc.sh', target, phase['id'],
                                   phase['branch'], base], env, run / 'helper.log')
            except QuotaExhausted as exc:
                if update:
                    from .review_update import quota_checkpoint
                    exc.receipt['writer_checkpoint'] = quota_checkpoint(
                        self.root, self.directory, state, phase, update, job_id, run_id, self.publication_file)
                raise
            if self.git('branch', '--show-current') != phase['branch']:
                raise ValueError('writer returned on a different branch')
            delta = self.changed(phase, baseline, base)  # this attempt's own delta must also be in scope
            changed = self.footprint(phase, base)     # the cumulative phase footprint against the approved base
            if update:
                changed = sorted(set(changed) | set(delta))  # repair may remove a path from the PR diff
            if not any(line.startswith('VERIFY: pass after ') for line in output.splitlines()):
                raise ValueError('writer returned without light verification evidence')
            context = read_json(run / 'context.json')
            return {'outcome': 'success', 'head_sha': self.git('rev-parse', 'HEAD'),
                    'verified_light': True, 'changed_files': changed, 'context': context}
        mode = self.grant_mode()
        reviewed = mode in (production.PRODUCTION, production.TRIAL)
        if kind in ('ship', 'finish') and reviewed:
            return (production.ship if kind == 'ship' else production.finish)(self, state, phase, run, self.publication_file)
        if kind == 'ship' and mode == 'demo':
            from .publication import ship
            return ship(self, state, phase, run, env)
        if kind in ('spec', 'review', 'security', 'risk'):
            if reviewed:
                return production.review(self, state, phase, kind, run, job_id, run_id, self.publication_file)
            from .publication import review
            return review(self, state, phase, kind, run, env)
        if kind in ('ship', 'finish'):
            # No model/manifest can grant publication rights. Until a trusted
            # publisher permission source is integrated these are safe boundaries.
            return {'outcome': 'blocked', 'reason': 'publication authorization required: ' + kind +
                    ' invokes commit/push/PR or merge; no publication was attempted'}
        if kind in ('task_gate', 'sprint_gate'):
            if mode == production.TRIAL:
                if kind != 'task_gate':
                    raise ValueError('a trial runs only the trial task gate; there is no trial sprint gate')
                return production.trial_gate(self, state, run, env)
            from .context import digest
            pinned = production.gate_guard(self, state)  # trial/mixed veto BEFORE the helper marks anything done
            self.call(['bash', 'scripts/workflow-stable/' + kind.replace('_', '-') + '.sh', target], env, run/'gate.log')
            summary = self.directory.parent/('task-gate.json' if kind == 'task_gate' else 'sprint-gate.json')
            facts = read_json(summary)
            if facts.get('ok') is not True or not facts.get('sha'):
                raise ValueError('gate helper did not produce a green exact-head summary')
            production.gate_head(self, state, facts['sha'], pinned)
            return {'outcome': 'success', 'gate_passed': True, 'head_sha': facts['sha'],
                    'gate_log_sha256': digest((run/'gate.log').read_bytes())}
        raise ValueError('production job kind not wired: ' + kind + '; semantic check required')

    def fork_point(self, base):
        """The commit this phase forked from `base`, same merge-base `production.inspect_worktree` publishes against.

        `base` is usually a MOVING remote ref (origin/dev): phase.sh fetches mid-attempt and another lane can land on it,
        so a diff against the tip would blame the writer for work that is not on the phase branch. A pinned SHA base
        resolves to itself; a HEAD with no common ancestor falls back to the ref (nothing to pin to)."""
        try:
            return self.git('merge-base', 'HEAD', base)
        except ValueError:
            return base

    def snapshot(self, base):
        from .context import digest
        paths = set(self.git('diff', '--name-only', self.fork_point(base)).splitlines())
        paths.update(self.git('ls-files', '--others', '--exclude-standard').splitlines())
        return {p: digest((self.root / p).read_bytes()) if (self.root / p).is_file() else None for p in paths}

    def changed(self, phase, baseline, base):
        from .manifest import in_scope
        current = self.snapshot(base)
        paths = {p for p in current.keys() | baseline.keys() if current.get(p) != baseline.get(p)}
        outside = sorted(p for p in paths if not in_scope(p, phase['allowed_paths']))
        if outside:
            raise ValueError('writer changed paths outside the approved footprint: ' + ', '.join(outside))
        return sorted(paths)

    def footprint(self, phase, base):
        """The cumulative phase footprint after an accepted attempt: everything now differing from the approved base.
        A retry retains earlier in-scope edits that its own delta (`changed`) does not show, yet publication inspects the whole
        branch diff, so the receipt must qualify the same set. Every path of it must lie within the approved footprint: a
        pre-existing out-of-scope change (contamination the attempt merely left alone) is refused here, never receipted."""
        from .manifest import in_scope
        paths = set(self.snapshot(base))
        outside = sorted(p for p in paths if not in_scope(p, phase['allowed_paths']))
        if outside:
            raise ValueError('phase footprint contains paths outside the approved footprint: ' + ', '.join(outside))
        return sorted(paths)

    def call(self, argv, env, log=None):
        if log:
            with log.open('x', encoding='utf-8') as stream:
                result = subprocess.run(argv, cwd=self.root, env=env, stdin=subprocess.DEVNULL,
                                        stdout=stream, stderr=subprocess.STDOUT)
            output = log.read_text()
        else:
            result = subprocess.run(argv, cwd=self.root, env=env, stdin=subprocess.DEVNULL)
            output = ''
        if result.returncode:
            from .quota import QuotaExhausted, failure
            receipt = failure(self.directory, env.get('WFC_JEV_JOB_ID'), env.get('WFC_JEV_JOB_RUN')) if env.get('WFC_JEV_JOB_RUN') else None
            if receipt:
                raise QuotaExhausted(receipt)
            raise ValueError('registered helper failed with exit ' + str(result.returncode))
        return output


def pin_context(root, directory, job_id, run_id):
    """Called by phase.sh after checkout, not before branch selection."""
    from .context import render
    executor = Executor(root, directory)
    executor.preflight()
    state = executor.controller.read()
    job = state['jobs'][job_id]
    if job.get('run_id') != run_id or job['status'] not in ('starting', 'running'):
        raise ValueError('stale context attempt')
    phase = Controller._phase(state, job)
    manifest = state['manifest']
    if executor.git('branch', '--show-current') != phase['branch']:
        raise ValueError('context must be pinned on the actual phase branch')
    from .review_update import current, before_writer
    update = current(state, phase)
    if update:
        before_writer(executor.root, executor.directory, state, phase, update, executor.publication_file)
    context = render(root, {'schema_version': 1, 'task_id': manifest['target'], 'phase_id': phase['id'],
                           'plan_revision': manifest['plan_revision'], 'semantic_approval': manifest['semantic_approval'],
                           'prompt': phase['prompt'], 'inputs': phase.get('inputs', [])},
                     {'plan_revision': manifest['plan_revision'], 'branch': phase['branch'],
                       'head_sha': executor.git('rev-parse', 'HEAD'), 'base_ref': executor.phase_base(state, phase),
                        'model_profile': os.environ.get('WFC_JEV_PROFILE'),
                        **({'accepted_review_findings': update['decision']} if update else {})})
    run = Path(directory) / 'jobs' / run_id
    path = run / ('context-' + context['sha256'] + '.md')
    try:
        with path.open('x', encoding='utf-8') as stream:
            stream.write(context['text'])
    except FileExistsError:
        if path.is_symlink() or path.read_text() != context['text']:
            raise ValueError('immutable context conflict')
    write_json(run / 'context.json', {k: v for k, v in {**context, 'path': str(path)}.items() if k != 'text'})
    return str(path)
