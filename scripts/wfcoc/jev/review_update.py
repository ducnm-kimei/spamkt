"""Bounded accepted-findings repair of one already authorized, unmerged trial PR."""
import copy
import json
import stat

from .context import digest

from . import ledger, production as pub
from .manifest import in_scope, jobs
from .state import Conflict

MAX_UPDATES = 2  # task lifetime; neither a plan repair nor retry resets this history


def current(state, phase):
    updates = [u for u in state.get('review_updates', []) if u['phase'] == phase['id']]
    return updates[-1] if updates else None


def authority(root, directory, state, phase, shipped, grant_file=None):
    """Read-only checks shared by acceptance, writer launch and publication."""
    file = pub.registered(directory)
    if not file or (grant_file and str(file.absolute()) != str(grant_file)):
        raise Conflict('review update requires a registered trial publication grant')
    grant = pub.load_grant(root, file, state)
    pub.entry_for(grant, phase, 'ship')
    if grant['mode'] != pub.TRIAL or shipped.get('publication_mode') != pub.TRIAL:
        raise Conflict('review update supports only an authorized trial PR')
    bound = pub.binding(grant, state, phase)
    if any(shipped.get(k) != bound[k] for k in ('repository', 'branch', 'base_branch')):
        raise Conflict('review update publication identity changed')
    tools = pub.Tools(root, pub.helper_env(state['manifest']['target'], root))
    if pub._base_sha(tools, grant) != shipped.get('trial_base_sha'):
        raise Conflict('review update trial base changed')
    listed = tools.gh_json('pr', 'list', '--head', phase['branch'], '--state', 'all', '--json', 'number')
    if [r.get('number') for r in listed] != [shipped['pr']]:
        raise Conflict('review update requires exactly the same single PR')
    history = pub.Ledger(directory, phase['id'])
    intents = history.bound('ship', **bound) + history.bound('update', **bound)
    outcomes = history.rows()
    if not any(any(o['id'] == r['id'] and o['stage'] == 'outcome' and o.get('settled')
                   and (o.get('pr') or o.get('adopted')) == shipped['pr'] for o in outcomes)
               and tools.is_ancestor(str(r.get('from_head')), shipped['head_sha']) for r in intents):
        raise Conflict('review update lacks a settled publication intent of this authorization')
    return grant, tools, bound


def writer_authority(root, directory, state, phase, update, grant_file=None):
    shipped = update['shipped']
    grant, tools, bound = authority(root, directory, state, phase, shipped, grant_file)
    if bound != update['binding']:
        raise Conflict('review update authorization changed')
    pub.verify_pr(tools, grant, phase['branch'], shipped['pr'], shipped['head_sha'], shipped['changed_files'])
    if (tools.git('branch', '--show-current') != phase['branch']
            or tools.git('rev-parse', 'HEAD') != shipped['head_sha']
            or pub._remote_head(tools, phase['branch']) != shipped['head_sha']):
        raise Conflict('review update requires the exact published PR head')
    return grant, tools, bound


def writer_tree(tools, grant, phase):
    """Validate the entire scope/index/symlink boundary before hashing any interrupted file."""
    base = tools.git('merge-base', 'HEAD', grant['base_ref'])
    paths = sorted({p for *_, p in pub._committed(tools, base, 'HEAD')} | set(pub._status(tools)[0]))
    facts = pub.inspect_worktree(tools, grant, phase, {'changed_files': paths})
    return {'base': facts['base'], 'head': facts['head'], 'files': {
        p: {'sha256': digest((tools.root/p).read_bytes()), 'mode': stat.S_IMODE((tools.root/p).stat().st_mode)}
        if (tools.root/p).is_file() else None for p in facts['paths']}}


def quota_checkpoint(root, directory, state, phase, update, job_id, run_id, grant_file=None):
    """Called only after a native, run-bound quota failure; never accept an arbitrary dirty tree as a retry."""
    grant, tools, bound = writer_authority(root, directory, state, phase, update, grant_file)
    return {'job_id': job_id, 'run_id': run_id, 'case_id': update['case_id'], 'binding': bound,
            'plan_revision': state['manifest']['plan_revision'], 'tree': writer_tree(tools, grant, phase)}


def before_writer(root, directory, state, phase, update, grant_file=None):
    grant, tools, bound = writer_authority(root, directory, state, phase, update, grant_file)
    job = state['jobs'][phase['id']+':write']
    prior = job.get('quota_resume_from')
    if prior:
        receipt = state['receipts'].get(prior, {})
        availability = receipt.get('availability') or {}
        checkpoint = receipt.get('writer_checkpoint')
        expected = {'job_id': job['id'], 'run_id': prior, 'case_id': update['case_id'], 'binding': bound,
                    'plan_revision': state['manifest']['plan_revision']}
        if (not job.get('quota_attempts') or receipt.get('outcome') != 'quota' or not isinstance(checkpoint, dict)
                or availability.get('job_id') != job['id'] or availability.get('job_run_id') != prior
                or any(checkpoint.get(k) != v for k, v in expected.items())
                or checkpoint.get('tree') != writer_tree(tools, grant, phase)):
            raise Conflict('interrupted review repair no longer matches its exact quota checkpoint')
    elif pub._status(tools)[0]:
        raise Conflict('review update requires a clean checkout at the exact published PR head')
    return grant, tools, bound


def repair_jobs(state, phase):
    """Jobs a review repair resets: the phase's and the task gate. A RED checkpoint (red_write/red_check) is proof about
    the tests, not about the code under review: it stays done, so the repair writer still has to attest those tests
    unchanged, and the test-only stage never re-runs after publication."""
    kept = {phase['id'] + ':red_write', phase['id'] + ':red_check'} if 'red' in phase else set()
    return {n for n, j in state['jobs'].items()
            if (j.get('phase') == phase['id'] or j['kind'] == 'task_gate') and n not in kept}


def accept(controller, state, case_id, decision, now):
    case = ledger.active(state)
    if (state.get('escalated') or not case or case['id'] != case_id or not case['delivered']
            or case['reason'] != ledger.REVIEW_FINDINGS):
        raise Conflict('fix requires the delivered findings case')
    job = state['jobs'].get(case['job_id']) or {}
    receipt = job.get('receipt') or {}
    if (job.get('kind') not in ('spec', 'review', 'security') or job.get('status') != 'needs_decision'
            or receipt.get('outcome') != 'success' or receipt.get('verdict') != 'findings'
            or not receipt.get('findings') or case['evidence'].get('receipt') != receipt):
        raise Conflict('fix requires successful exact-head review findings')
    phase = controller._phase(state, job)
    shipped = state['jobs'][phase['id'] + ':ship'].get('receipt') or {}
    if controller._publication_error(job, job['kind'], receipt, shipped) or receipt.get('reviewed_sha') != shipped.get('head_sha'):
        raise Conflict('fix findings are not bound to the shipped PR head')
    if (not isinstance(decision, dict) or set(decision) != {'reviewed_sha', 'findings'}
            or decision['reviewed_sha'] != shipped['head_sha'] or not isinstance(decision['findings'], list)
            or not 1 <= len(decision['findings']) <= 16 or len(json.dumps(decision).encode()) > 4096):
        raise Conflict('fix needs bounded accepted findings and the exact reviewed_sha')
    for finding in decision['findings']:
        if (not isinstance(finding, dict) or set(finding) != {'path', 'finding', 'verification'}
                or not all(isinstance(v, str) and v.strip() for v in finding.values())
                or not in_scope(finding['path'], phase['allowed_paths']) or pub.protected(finding['path'])):
            raise Conflict('fix needs verified findings within the approved phase footprint')
    selected = repair_jobs(state, phase)
    if (len(state.get('review_updates', [])) >= MAX_UPDATES
            or any(state['jobs'][n]['attempts'] >= ledger.MAX_ATTEMPTS for n in selected)):
        raise Conflict('review update or job attempt budget exhausted; escalate')
    if (not state['manifest']['execution_authorized'] or state['manifest']['kind'] != 'task'
            or state['jobs'][phase['id'] + ':finish']['status'] != 'pending'
            or any(j['status'] in ('starting', 'running') for j in state['jobs'].values())
            or any(j.get('phase') != phase['id'] and j['status'] != 'pending'
                   and j['kind'] != 'task_gate' and phase['id'] + ':finish' in j['depends']
                   for j in state['jobs'].values())):
        raise Conflict('review update cannot rewrite active or completed publication history')
    update = {'case_id': case_id, 'phase': phase['id'], 'decision': copy.deepcopy(decision),
              'shipped': copy.deepcopy(shipped), 'jobs': copy.deepcopy(state['jobs']), 'at': now,
              'state_revision': state['revision']}
    grant, _, bound = authority(controller.root, controller.directory, state, phase, shipped)
    update['binding'] = bound
    before_writer(controller.root, controller.directory, state, phase, update, grant['grant_file'])
    # One atomic state write archives all old evidence and invalidates every downstream exact-head gate.
    state.setdefault('review_updates', []).append(update)
    fresh = jobs(state['manifest'])
    for name in selected:
        fresh[name]['attempts'] = state['jobs'][name]['attempts']
        state['jobs'][name] = fresh[name]
    case.update(status='resolved', resolution={'directive': 'fix', 'at': now, 'state_revision': state['revision'],
                                               'review_update': len(state['review_updates'])})
    ledger.supersede(state, now, job_ids=selected)
    state['status'] = 'running'


def ship(executor, state, phase, run, grant_file, update):
    """Update only the recorded PR with a normal fast-forward push. Never create/adopt another PR.

    A prepared row pins the exact commit BEFORE push. Unknown commit/push effects stay blocked;
    a lost push response can only be adopted at that exact prepared head, never at an arbitrary descendant.
    """
    old = update['shipped']
    grant, tools, bound = authority(executor.root, executor.directory, state, phase, old, grant_file)
    if bound != update['binding']:
        raise Conflict('review update authorization changed')
    history = pub.Ledger(executor.directory, phase['id'])
    write = state['jobs'][phase['id'] + ':write'].get('receipt') or {}
    facts = pub.inspect_worktree(tools, grant, phase, write)
    head, paths = facts['head'], facts['paths']
    matching = history.bound('update', case_id=update['case_id'], pr=old['pr'], **bound)
    if write.get('verified_light') is not True or (not matching and write.get('head_sha') != head):
        raise Conflict('review update lacks the accepted writer head/verification')
    if not tools.is_ancestor(old['head_sha'], head):
        raise Conflict('review update must descend from the exact previous PR head')
    pending = history.unresolved('update')
    if pending:
        if len(pending) != 1 or pending[0] not in matching:
            return pub.ambiguous('unrelated or multiple unresolved review update intents; reconcile')
        intent = pending[0]['id']
        prepared = [r for r in history.rows() if r['id'] == intent and r['stage'] == 'prepared']
        if (len(prepared) != 1 or prepared[0].get('head_sha') != head or prepared[0].get('paths') != paths
                or facts['dirty'] or pub._remote_head(tools, phase['branch']) != head):
            return pub.ambiguous('review update intent unresolved without exact prepared/pushed head; reconcile')
        pub.verify_pr(tools, grant, phase['branch'], old['pr'], head, paths)
        history.settle(intent, 'update', True, pr=old['pr'], head_sha=head, adopted=True, run_id=run.name)
        return pub._ship_receipt(tools, grant, pub.entry_for(grant, phase, 'ship'), phase, run,
                                 old['pr'], head, paths, True, facts['base'])
    if matching:
        # Receipt collection may have crashed after settlement. Adopt only a positively recorded exact head.
        settled = [r for r in history.rows() if r['stage'] == 'outcome' and r.get('settled')
                   and r['id'] in {m['id'] for m in matching} and r.get('head_sha') == head]
        if not settled or facts['dirty'] or pub._remote_head(tools, phase['branch']) != head:
            raise Conflict('settled review update does not match this exact head; reconcile')
        return pub._ship_receipt(tools, grant, pub.entry_for(grant, phase, 'ship'), phase, run,
                                 old['pr'], head, paths, True, facts['base'])
    pub.verify_pr(tools, grant, phase['branch'], old['pr'], old['head_sha'], old['changed_files'])
    if pub._remote_head(tools, phase['branch']) != old['head_sha']:
        raise Conflict('review update remote differs from the exact previous PR head')
    if head == old['head_sha'] and not facts['dirty']:
        raise Conflict('review update requires changed code and a new reviewed head')
    if facts['dirty']:
        dirty, staged = pub._status(tools)
        if staged or not dirty or not set(dirty) <= set(paths):
            raise Conflict('review update worktree changed before staging')
        tools.git('--literal-pathspecs', 'add', '-A', '--', *dirty)
        tools.git('commit', '-q', '-m', 'fix: address accepted review findings for ' + phase['id'])
    final = pub.inspect_worktree(tools, grant, phase, write)
    head = final['head']
    if (final['dirty'] or not set(final['paths']) <= set(paths) or head == old['head_sha']
            or not tools.is_ancestor(old['head_sha'], head)):
        raise Conflict('review update commit evidence is ambiguous; reconcile')
    paths = final['paths']
    # Re-read the exact old PR immediately before push; a concurrent remote change is never forced away.
    _, _, current_binding = authority(executor.root, executor.directory, state, phase, old, grant_file)
    if current_binding != bound:
        raise Conflict('review update authorization changed before push')
    pub.verify_pr(tools, grant, phase['branch'], old['pr'], old['head_sha'], old['changed_files'])
    intent = history.intent('update', run.name, case_id=update['case_id'], pr=old['pr'],
                             from_head=old['head_sha'], paths=paths, **bound)
    history.append(id=intent, stage='prepared', effect='update', head_sha=head, paths=paths)
    code, _ = tools.run(['git', 'push', '-q', 'origin', head + ':refs/heads/' + phase['branch']], check=False)
    if pub._remote_head(tools, phase['branch']) != head:
        history.settle(intent, 'update', False, helper_exit=code, run_id=run.name)
        return pub.ambiguous('review update push outcome is not the exact prepared head; reconcile')
    pub.verify_pr(tools, grant, phase['branch'], old['pr'], head, paths)
    history.settle(intent, 'update', True, pr=old['pr'], head_sha=head, helper_exit=code, run_id=run.name)
    return pub._ship_receipt(tools, grant, pub.entry_for(grant, phase, 'ship'), phase, run,
                             old['pr'], head, paths, False, facts['base'])
