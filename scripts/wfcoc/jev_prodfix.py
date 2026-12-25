"""Shared fixture for production publication tests.

Real: bare git origin, isolated git worktree, ship.sh/finish.sh/cook-merge-check.sh/pr_risk.py,
dispatch.sh/router/receipts, Jev controller/store/supervisor/worker processes.
Fake (external seam only): the `gh` binary (GitHub) and the `claude` binary (model provider).
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import textwrap

from jev.artifacts import write_json
from jev.context import digest
from jev.controller import Controller
from jev.runtime import Runtime

REPO = Path(__file__).resolve().parents[2]
TARGET = 'JEVP-01'
PHASE = 'JEVP-01a'
BRANCH = 'cook2/JEVP-01a'
SLUG = 'acme/spamkt'

FAKE_GH = r'''#!/usr/bin/env python3
import fcntl, json, os, subprocess, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, 'gh-state.json')
args = sys.argv[1:]
with open(os.path.join(HERE, 'gh-calls.jsonl'), 'a') as f:
    f.write(json.dumps({'argv': args, 'cwd': os.getcwd(), 'pid': os.getpid()}) + '\n')
lock = open(os.path.join(HERE, 'gh.lock'), 'w'); fcntl.flock(lock, fcntl.LOCK_EX)
def load():
    try: return json.load(open(STATE))
    except OSError: return {'repo': 'acme/spamkt', 'prs': [], 'inject': {}, 'next': 1}
def save(s): json.dump(s, open(STATE, 'w'))
s = load(); inj = s.get('inject', {})
def git(*a, check=True):
    r = subprocess.run(['git', '--git-dir', s['bare'], *a], capture_output=True, text=True,
                       env={**os.environ, 'GIT_AUTHOR_NAME': 'gh', 'GIT_AUTHOR_EMAIL': 'gh@x', 'GIT_COMMITTER_NAME': 'gh', 'GIT_COMMITTER_EMAIL': 'gh@x'})
    if check and r.returncode: print(r.stderr, file=sys.stderr); sys.exit(1)
    return r.stdout.strip()
def opt(name, default=None, multi=False):
    out = [args[i + 1] for i, a in enumerate(args) if a == name and i + 1 < len(args)]
    return out if multi else (out[0] if out else default)
def emit(value):
    jq = opt('--jq')
    if jq:
        r = subprocess.run(['jq', '-r', jq], input=json.dumps(value), capture_output=True, text=True)
        if r.returncode: print(r.stderr, file=sys.stderr); sys.exit(1)
        print('' if r.stdout.strip() == 'null' else r.stdout, end='')
    else: print(json.dumps(value))
def full(pr):
    if pr['state'] == 'OPEN':
        pr['headRefOid'] = git('rev-parse', 'refs/heads/' + pr['head'])
        save(s)
    files = pr.get('files')
    if pr['state'] == 'OPEN':
        mb = git('merge-base', 'refs/heads/' + pr['base'], pr['headRefOid'], check=False)
        files = [x for x in git('diff', '--name-only', '--no-renames', mb, pr['headRefOid']).splitlines() if x]
    return {'number': pr['number'], 'url': 'https://github.com/%s/pull/%d' % (s['repo'], pr['number']),
            'state': pr['state'], 'mergedAt': pr.get('mergedAt'),
            'mergeCommit': {'oid': pr['mergeCommit']} if pr.get('mergeCommit') else None,
            'headRefName': pr['head'], 'headRefOid': pr['headRefOid'], 'baseRefName': pr['base'],
            'title': pr['title'], 'isCrossRepository': False, 'changedFiles': len(files),
            'files': [{'path': x} for x in files], 'labels': [{'name': n} for n in pr['labels']],
            'comments': [{'body': b} for b in pr['comments']]}
def find(ref):
    ref = str(ref).rstrip('/').split('/')[-1]
    return next((p for p in s['prs'] if str(p['number']) == ref or p['head'] == ref), None)
def hang(kind):
    if inj.get(kind) in ('hang_before', 'hang_after'): time.sleep(3600)
cmd = args[:2]
if cmd == ['repo', 'view']:
    emit({'nameWithOwner': s['repo'], 'owner': {'login': s['repo'].split('/')[0]}, 'name': s['repo'].split('/')[1]})
elif cmd == ['pr', 'list']:
    head, state = opt('--head'), opt('--state', 'open')
    rows = [p for p in s['prs'] if p['head'] == head and (state == 'all' or p['state'].lower() == state)
            and not (inj.get('hide_list') and p['number'] in inj['hide_list'])]
    emit([full(p) for p in rows])
elif cmd == ['pr', 'view']:
    pr = find(args[2])
    if not pr: print('no PR', file=sys.stderr); sys.exit(1)
    emit(full(pr))
elif cmd == ['pr', 'create']:
    if inj.get('create') == 'hang_before': time.sleep(3600)
    head = opt('--head'); sha = git('rev-parse', 'refs/heads/' + head)
    n = s['next']; s['next'] += 1
    labels = [x for l in opt('--label', '', True) for x in l.split(',') if x]
    s['prs'].append({'number': n, 'head': head, 'base': opt('--base'), 'headRefOid': sha, 'state': 'OPEN',
                     'title': opt('--title'), 'labels': labels, 'comments': [], 'body': open(opt('--body-file')).read()})
    git('update-ref', 'refs/pull/%d/head' % n, sha); save(s)
    if inj.get('create') == 'hang_after': time.sleep(3600)
    if inj.get('create') == 'then_fail': print('simulated lost response', file=sys.stderr); sys.exit(1)
    print('https://github.com/%s/pull/%d' % (s['repo'], n))
elif cmd == ['pr', 'edit']:
    pr = find(args[2])
    for l in opt('--add-label', '', True):
        pr['labels'] += [x for x in l.split(',') if x and x not in pr['labels']]
    save(s)
elif cmd == ['pr', 'comment']:
    pr = find(args[2]); pr['comments'].append(open(opt('--body-file')).read()); save(s)
    if inj.get('advance_base'):  # unrecorded work lands on the PR's base branch while the helper runs (a race on GitHub's side)
        base = 'refs/heads/' + pr['base']; tip = git('rev-parse', base)
        git('update-ref', base, git('commit-tree', tip + '^{tree}', '-p', tip, '-m', 'unrecorded movement'))
elif cmd == ['pr', 'merge']:
    pr = find(args[2]); mode = inj.get('merge')
    if mode == 'hang_before': time.sleep(3600)
    if mode == 'noop': sys.exit(0)
    if opt('--match-head-commit') != pr['headRefOid']: print('head moved', file=sys.stderr); sys.exit(1)
    dev = git('rev-parse', 'refs/heads/' + pr['base'])
    tree = git('merge-tree', '--write-tree', dev, pr['headRefOid']).splitlines()[0]
    mc = git('commit-tree', tree, '-p', dev, '-m', '%s (#%d)' % (pr['title'], pr['number']))
    mb = git('merge-base', dev, pr['headRefOid'])
    pr['files'] = [x for x in git('diff', '--name-only', '--no-renames', mb, pr['headRefOid']).splitlines() if x]
    git('update-ref', 'refs/heads/' + pr['base'], mc); git('update-ref', '-d', 'refs/heads/' + pr['head'], check=False)
    pr.update(state='MERGED', mergeCommit=mc, mergedAt='2026-12-13T00:00:00Z'); save(s)
    if mode == 'hang_after': time.sleep(3600)
    if mode == 'then_fail': print('simulated merge response lost', file=sys.stderr); sys.exit(1)
    print('merged')
elif cmd == ['api', 'graphql']:
    emit({'data': {'repository': {'pullRequest': {'reviewThreads': {'nodes': []}}}}})
elif cmd == ['issue', 'create']:
    print('https://github.com/%s/issues/1' % s['repo'])
else:
    print('fake gh: unsupported ' + ' '.join(args), file=sys.stderr); sys.exit(2)
'''

FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, re, sys
HERE = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
prompt = args[args.index('-p') + 1]
model = args[args.index('--model') + 1] if '--model' in args else '?'
facts = json.loads(re.search(r'^JEV-FACTS: (.*)$', prompt, re.M).group(1)) if 'JEV-FACTS:' in prompt else {}
kind = facts.get('kind', '?')
with open(os.path.join(HERE, 'claude-calls.jsonl'), 'a') as f:
    f.write(json.dumps({'model': model, 'kind': kind, 'prompt': prompt, 'args': args}) + '\n')
script = json.load(open(os.path.join(HERE, 'claude-script.json'))) if os.path.exists(os.path.join(HERE, 'claude-script.json')) else {}
mode = script.get(kind, 'clean')
sha, files = facts.get('sha', '0' * 40), facts.get('files', [])
def trailer(verdict='clean', findings=0, conclusion='sạch', sha_=None, reviewer=None):
    out = ['', '---', 'Reviewer: ' + (reviewer or facts.get('reviewer', '?')), 'Reviewed-SHA: ' + (sha_ or sha),
           'Verdict: ' + verdict, 'Findings: %d' % findings, 'Files-Checked:'] + ['- ' + x for x in files]
    if facts.get('acceptance'): out += ['Acceptance-Checked:'] + ['- ' + x for x in facts['acceptance']]
    return '\n'.join(out + ['Kết luận: ' + conclusion])
marker = {'security': '[security-review %s]', 'review': '[code-review %s]', 'spec': '[spec-review %s]'}.get(kind, '%s') % sha[:7]
if kind == 'risk':
    doc = {'pr': facts.get('pr'), 'risk': 'low', 'touches_sensitive_data': False, 'invariants_at_risk': [], 'owner_review_recommended': False, 'reasons': ['bounded change']}
    if mode == 'extra_field': doc['verdict'] = 'clean'
    if mode == 'bad_enum': doc['risk'] = 'fine'
    if mode == 'high': doc.update(risk='high', reasons=['touches sensitive paths'])
    text = json.dumps(doc)
elif mode == 'json_only':
    text = json.dumps({'reviewed_sha': sha, 'verdict': 'clean', 'findings': [], 'files_checked': files, 'checked_acceptance': facts.get('acceptance', [])})
elif mode == 'findings':
    text = marker + '\nCó lỗi nghiêm trọng.' + trailer('findings', 1, 'có phát hiện')
elif mode == 'stale':
    text = marker + '\nOK.' + trailer(sha_='1' * 40)
elif mode == 'wrong_reviewer':
    text = marker + '\nOK.' + trailer(reviewer='some-other-reviewer')
elif mode == 'missing_files':
    text = marker + '\nOK.' + trailer().replace('- ' + files[0], '- unrelated.md') if files else marker
else:
    text = marker + '\nĐã đọc diff thật của đúng SHA; không có phát hiện.' + trailer()
family = script.get('model_family_' + kind) or ('opus' if 'opus' in model else 'sonnet' if 'sonnet' in model else model)
print(json.dumps({'type': 'result', 'subtype': 'success', 'is_error': False, 'result': text,
                  'modelUsage': {'claude-%s-5-5' % family: {}}, 'usage': {'input_tokens': 10, 'output_tokens': 5},
                  'total_cost_usd': 0.01}))
'''


CI_STUB = r'''#!/usr/bin/env bash
# fixture stand-in for scripts/cook-local-ci.sh (Docker): same arguments, same result file contract
set -euo pipefail
ROOT=$(git rev-parse --show-toplevel); ROOT=$(git -C "$ROOT" worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
SHA=$(git rev-parse --verify "$1^{commit}")
OUT=${COOK_CI_OUT:-$ROOT/.cook/local-ci}; mkdir -p "$OUT"
printf '%s|%s|%s|%s\n' "${COOK_CI_TIER:-}" "${COOK_CI_BASE_BRANCH:-dev}" "$SHA" "$(printf '%s' "${COOK_CI_FILES:-}" | tr '\n' ',')" >> "$OUT/ci-calls.log"
[ -e "$ROOT/.cook/ci-fail" ] && { printf '{"sha":"%s","ok":false,"mode":"task","steps":{},"at":"x"}\n' "$SHA" > "$OUT/$SHA.json"; exit 1; }
printf '{"sha":"%s","ok":true,"mode":"%s","steps":{},"at":"x"}\n' "$SHA" "${COOK_CI_TIER:-fast}" > "$OUT/$SHA.json"
'''


def sh(*argv, cwd=None, env=None, check=True):
    r = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True)
    if check and r.returncode:
        raise RuntimeError('%s failed: %s%s' % (argv, r.stdout, r.stderr))
    return r.stdout.strip()


TRIAL_BASE = 'feat/jev-trial-base'


def grant_phase(trial=False, **over):
    entry = {'branch': BRANCH, 'base': 'origin/' + (TRIAL_BASE if trial else 'dev'),
             'allowed_paths': ['docs/qa/prod-note.md'], 'effects': ['ship'] if trial else ['ship', 'finish'],
             'max_gate': 'R3'}
    entry.update(over)
    return entry


class First:
    def choose(self, state, options, instructions):
        return {'source': 'test', 'choice': next(iter(options)), 'usage': None}


class World:
    def __init__(self, tmp, allowed=('docs/qa/prod-note.md',), risk='R1', acceptance=('note exists',), pin_base=False,
                 trial=False, target=TARGET, trial_history=()):
        self.target, self.phase_id = target, target + 'a'
        self.branch = 'cook2/' + self.phase_id
        self.tmp = Path(os.path.realpath(tmp))
        self.allowed, self.risk, self.acceptance = list(allowed), risk, list(acceptance)
        self.bin = self.tmp / 'bin'
        self.bin.mkdir()
        self.home = self.tmp / 'home'
        self.home.mkdir()
        (self.home / '.gitconfig').write_text('[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = dev\n')
        for name, code in (('gh', FAKE_GH), ('claude', FAKE_CLAUDE)):
            (self.bin / name).write_text(code)
            (self.bin / name).chmod(0o755)
        self.private = self.tmp / 'private'
        self.private.mkdir(mode=0o700)
        self.bare = self.tmp / 'origin.git'
        self.main = self.tmp / 'main'
        clean = {k: v for k, v in os.environ.items()
                 if not k.startswith(('COOK2_', 'COOK_', 'COOK3_', 'WFC_', 'GIT_')) and k != 'BASH_ENV'}
        self.env = {**clean, 'HOME': str(self.home), 'PATH': str(self.bin) + os.pathsep + clean['PATH'],
                    'GIT_CONFIG_GLOBAL': str(self.home / '.gitconfig')}
        sh('git', 'init', '-q', '--bare', str(self.bare), env=self.env)
        sh('git', 'init', '-q', '-b', 'dev', str(self.main), env=self.env)
        self._seed()
        self.tooling_sha = sh('git', 'rev-parse', 'HEAD', cwd=self.main, env=self.env)
        sh('git', 'remote', 'add', 'origin', str(self.bare), cwd=self.main, env=self.env)
        sh('git', 'push', '-q', 'origin', 'dev', cwd=self.main, env=self.env)
        self.trial = trial
        self.trial_branch = 'feat/jev-trial-base'
        if trial:  # a feature base that differs from dev: dev must never be touched by a trial
            sh('git', 'switch', '-q', '-c', self.trial_branch, cwd=self.main, env=self.env)
            (self.main / 'docs/qa/trial-base.md').write_text('feature base\n')
            sh('git', 'add', '-A', cwd=self.main, env=self.env)
            sh('git', 'commit', '-q', '-m', 'feature base', cwd=self.main, env=self.env)
            for name in trial_history:  # merges of an earlier trial task: the feature base the next task starts from
                (self.main / name).write_text('earlier trial merge\n')
                sh('git', 'add', '-A', cwd=self.main, env=self.env)
                sh('git', 'commit', '-q', '-m', 'earlier trial merge (#0)', cwd=self.main, env=self.env)
            sh('git', 'push', '-q', 'origin', self.trial_branch, cwd=self.main, env=self.env)
            sh('git', 'switch', '-q', 'dev', cwd=self.main, env=self.env)
        sh('git', 'fetch', '-q', 'origin', cwd=self.main, env=self.env)
        self.base_ref = 'origin/' + (self.trial_branch if trial else 'dev')
        self.root = self.tmp / ('spamkt-cook2-' + target.lower())
        sh('git', 'worktree', 'add', '-q', '-b', self.branch, str(self.root), self.base_ref, cwd=self.main, env=self.env)
        self.directory = self.root / '.cook2' / target / 'jev'
        (self.bin / 'gh-state.json').write_text(json.dumps(
            {'repo': SLUG, 'bare': str(self.bare), 'prs': [], 'inject': {}, 'next': 1}))
        prompt = self.root / '.cook2' / target / 'prompt.md'
        prompt.parent.mkdir(parents=True)
        prompt.write_text('Approved instruction: write the production note only.')
        self.prompt_text = prompt.read_text()
        self.base_sha = self.git('rev-parse', self.base_ref)
        self.phase = {'id': self.phase_id, 'branch': self.branch, 'base': self.base_sha if pin_base else self.base_ref,
                      'prompt': {'path': '.cook2/%s/prompt.md' % target, 'sha256': digest(prompt.read_bytes())},
                      'allowed_paths': self.allowed, 'acceptance': self.acceptance,
                      'title': 'docs: add production note', 'complexity': 'low', 'risk': risk}
        self.controller = Controller(self.root, self.directory, client=First())
        self.controller.register({'schema_version': 1, 'kind': 'task', 'target': target, 'plan_revision': 1,
                                  'execution_authorized': True, 'semantic_approval': 'checked-plan',
                                  'requirements_hash': 'a' * 64, 'phases': [self.phase]})
        write_json(self.directory / 'config.json', {'schema_version': 1, 'mode': 'active', 'scopes': ['phase']})

    def _seed(self):
        files = {}
        for pattern in ('scripts/workflow-stable/*', 'scripts/cook2-lib.sh', 'scripts/cook2-launch.sh', 'scripts/cook2-progress.sh',
                        'scripts/cook-merge-check.sh', 'scripts/cook-local-ci.sh', '.github/scripts/pr_risk.py', '.claude/agents/*.md'):
            for p in REPO.glob(pattern):
                if p.is_file() and not p.name.startswith('test_'):
                    files[str(p.relative_to(REPO))] = p
        for p in (REPO / 'scripts/wfcoc').rglob('*'):
            if p.is_file() and '__pycache__' not in p.parts and not p.name.startswith('test_'):
                files[str(p.relative_to(REPO))] = p
        for rel, p in files.items():
            dest = self.main / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, dest)
        stub = ('#!/usr/bin/env bash\nset -e\nt=$1\nmkdir -p .cook2 && touch .cook2/gate-helper-ran\ngit fetch -q origin dev\nmkdir -p ".cook2/$t"\n'
                'if [ -e .cook2/stale-gate ]; then sha=$(git rev-parse origin/dev~1); else sha=$(git rev-parse origin/dev); fi\n'
                'printf \'{"ok": true, "sha": "%s"}\' "$sha" > ".cook2/$t/task-gate.json"\n')
        (self.main / 'scripts/workflow-stable/task-gate.sh').write_text(stub)
        # Stand-in for the Docker-backed local CI (the only part of the gate chain that needs Docker): it honours the
        # same COOK_CI_* contract and records what it was asked, so tests can prove WHICH commit/base/dir it ran for.
        (self.main / 'scripts/cook-local-ci.sh').write_text(CI_STUB)
        for rel, text in {'.gitignore': '.cook2/\n__pycache__/\n', 'docs/other.md': 'unrelated\n', 'docs/qa/keep.md': 'k\n',
                          'apps/web/app.ts': 'export {}\n', 'apps/zalo-gateway/src/queue.ts': 'export const q = 1\n',
                          'apps/api/db/schema.sql': 'select 1;\n'}.items():
            (self.main / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.main / rel).write_text(text)
        sh('git', 'add', '-A', cwd=self.main, env=self.env)
        sh('git', 'commit', '-q', '-m', 'seed', cwd=self.main, env=self.env)

    # --- git helpers -------------------------------------------------
    def git(self, *a, **k):
        return sh('git', *a, cwd=self.root, env=self.env, **k)

    def write(self, rel, text='production note\n'):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def commit_all(self, message='work'):
        self.git('add', '-A')
        self.git('commit', '-q', '-m', message)

    def head(self):
        return self.git('rev-parse', 'HEAD')

    def remote_branch(self):
        out = self.git('ls-remote', '--heads', 'origin', self.branch)
        return out.split()[0] if out else None

    def remote_dev(self):
        return sh('git', '--git-dir', str(self.bare), 'rev-parse', 'refs/heads/dev', env=self.env)

    def mark_write_done(self, changed=None):
        """Simulate the (already tested) supervised writer's accepted receipt; no publication yet."""
        job = self.phase_id + ':write'
        with self.controller.store._lock():
            state = self.controller.store._read()
            state['jobs'][job].update(status='done', attempts=1, run_id='f' * 32, receipt={
                'outcome': 'success', 'head_sha': self.head(), 'verified_light': True,
                'changed_files': sorted(changed if changed is not None else self.allowed)})
            self.controller.store._write(state)

    # --- grant -------------------------------------------------------
    def grant(self, name='grant.json', phase=None, mode=0o600, **top):
        state = self.controller.read()
        doc = {'schema_version': 2, 'action': 'production_publish_reviewed_dev_merge', 'target': self.target,
               'manifest_hash': state['manifest_hash'], 'repository': SLUG, 'base_branch': 'dev',
               'phases': {self.phase_id: phase or grant_phase(branch=self.branch, allowed_paths=self.allowed)}}
        if self.trial:
            doc.update(action='trial_publish_reviewed_feature_base', base_branch=self.trial_branch,
                       base_sha=self.base_sha, tooling_sha=self.tooling_sha,
                       phases={self.phase_id: phase or grant_phase(trial=True, branch=self.branch,
                                                                  allowed_paths=self.allowed)})
        doc.update(top)
        path = self.private / name
        path.write_text(json.dumps(doc))
        path.chmod(mode)
        return path

    # --- runtime -----------------------------------------------------
    def runtime(self, grant=None):
        runtime = Runtime(self.root, self.directory, controller=self.controller, publication_file=grant)
        return runtime

    def tick_until(self, runtime, stop=('done', 'needs_task_decision', 'needs_leader_decision', 'escalated'),
                   limit=60):
        last = None
        for _ in range(limit):
            last = runtime.tick(wait=10)
            if last['status'] in stop:
                return last
        raise AssertionError('no boundary reached: %s' % last)

    def job(self, kind):
        return self.controller.read()['jobs'][self.phase_id + ':' + kind]

    def calls(self, name):
        file = self.bin / (name + '-calls.jsonl')
        return [json.loads(x) for x in file.read_text().splitlines()] if file.exists() else []

    def gh_calls(self, *prefix):
        return [c for c in self.calls('gh') if c['argv'][:len(prefix)] == list(prefix)]

    def gh_state(self):
        return json.loads((self.bin / 'gh-state.json').read_text())

    def inject(self, **kw):
        state = self.gh_state()
        state['inject'] = kw
        (self.bin / 'gh-state.json').write_text(json.dumps(state))

    def claude_script(self, **kw):
        (self.bin / 'claude-script.json').write_text(json.dumps(kw))

    def apply_env(self, extra=None):
        """Patch dict for os.environ so supervised processes find fake gh/claude."""
        return {'HOME': str(self.home), 'PATH': self.env['PATH'], 'GIT_CONFIG_GLOBAL': self.env['GIT_CONFIG_GLOBAL'],
                **(extra or {})}

    # --- durable ledger (owner-facing evidence of intents) -------------
    @property
    def ledger(self):
        return self.directory / 'publication' / (self.phase_id + '.jsonl')

    def ledger_rows(self):
        return [json.loads(x) for x in self.ledger.read_text().splitlines()]

    def rewrite_ledger(self, change):
        """Apply `change(row)` to every row (age it, or tamper one fact) and write the ledger back."""
        rows = [change(dict(r)) for r in self.ledger_rows()]
        self.ledger.write_text(''.join(json.dumps(r, sort_keys=True) + '\n' for r in rows))

    def age_ledger(self):
        self.rewrite_ledger(lambda r: {**r, 'ts': 1.0})

    def external_pr(self):
        """What GitHub would show after an in-flight request lands (or someone else opens a PR) for the pushed head."""
        sh('gh', 'pr', 'create', '--base', 'dev', '--head', self.branch, '--title', 'x', '--body-file', '/dev/null',
           cwd=self.root, env=self.env)

    def force_state(self, **statuses):
        """Test-only state edit: {job kind: (status, receipt-or-None)}; the same technique as mark_write_done."""
        with self.controller.store._lock():
            state = self.controller.store._read()
            for kind, (status, receipt) in statuses.items():
                job = state['jobs'][kind if ':' in kind else self.phase_id + ':' + kind]
                job.update(status=status, attempts=max(job['attempts'], 1), run_id=job.get('run_id') or 'c' * 32)
                if receipt is not None:
                    job['receipt'] = receipt
            self.controller.store._write(state)

    def ship_manually(self, risk=None, changed=None):
        """A trusted human runs the real ship.sh; used so review/finish tests do not depend on the publisher."""
        env = {**self.env, 'COOK2_SPRINT': self.target}
        sh('bash', 'scripts/workflow-stable/ship.sh', self.target, self.phase_id, 'docs: add production note', 'summary',
           'review', 'n/a', '0', cwd=self.root, env=env)
        pr = self.gh_state()['prs'][-1]
        receipt = {'outcome': 'success', 'pr': pr['number'], 'url': 'https://github.com/%s/pull/%d' % (SLUG, pr['number']),
                   'head_sha': self.head(), 'risk': risk or self.risk, 'changed_files': sorted(changed or self.allowed),
                   'publication_mode': 'production', 'repository': SLUG, 'branch': self.branch, 'base_branch': 'dev',
                   'classified_risk': risk or self.risk, 'needs_owner': False}
        with self.controller.store._lock():
            state = self.controller.store._read()
            state['jobs'][self.phase_id + ':ship'].update(status='starting', run_id='e' * 32, attempts=1)
            self.controller.store._write(state)
        self.controller.complete(self.phase_id + ':ship', 'e' * 32, receipt)
        return receipt
