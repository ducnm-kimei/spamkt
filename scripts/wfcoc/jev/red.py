"""Controller-enforced RED checkpoint (issue #1931): a test-only stage, one fixed Docker command run by the executor,
and a verdict that accepts only a genuinely failing assertion of the expected behavior.

Nothing here is model-controlled except the declared test file names and optional expected-behavior substrings, and
those are validated against a closed grammar. The command is fixed (`make test-red`); a model never supplies argv,
environment, a working directory or a shell fragment.
"""
import re

from .context import digest
from .manifest import HASH, SHA, in_scope, relative

COMMAND = 'make test-red'
MAX_TESTS = 16
MAX_EXPECT = 16
MAX_EXPECT_LEN = 200
RUN_ID = re.compile(r'[0-9a-f]{32}')
# A declared test file: a canonical relative path made of safe characters only (no space, quote, `$`, backtick, `;`,
# glob or leading `-`) that ends in a Vitest test suffix. It becomes one `make` argument and one Vitest filter.
TEST_FILE = re.compile(r'[A-Za-z0-9_][A-Za-z0-9._/@+-]*\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)')
# The test-only stage may touch test files and test support only.
TEST_PATH = re.compile(r'(?:.*/)?(?:test|tests|__tests__|__fixtures__|fixtures)/.+|.+\.(?:test|spec)\.[cm]?[jt]sx?')
SKIPPED = ('pending', 'skipped', 'todo', 'disabled')


def validate_spec(spec, allowed_paths):
    """Normalized `{"tests": [...], "expect": [...]}`; anything else is refused."""
    if not isinstance(spec, dict) or set(spec) - {'tests', 'expect'}:
        raise ValueError('red checkpoint accepts only tests and expect; commands, env and profiles are not permitted')
    tests, expect = spec.get('tests'), spec.get('expect', [])
    if not isinstance(tests, list) or not 1 <= len(tests) <= MAX_TESTS or len(set(tests)) != len(tests):
        raise ValueError('red checkpoint needs 1..%d distinct test files' % MAX_TESTS)
    for path in tests:
        if not isinstance(path, str) or not TEST_FILE.fullmatch(path):
            raise ValueError('red test file is not a safe canonical *.test.* / *.spec.* path: %r' % (path,))
        relative(path)
        if not in_scope(path, allowed_paths):
            raise ValueError('red test file is outside the phase scope: ' + path)
    if (not isinstance(expect, list) or len(expect) > MAX_EXPECT
            or not all(isinstance(e, str) and 0 < len(e.strip()) and len(e) <= MAX_EXPECT_LEN
                       and '\n' not in e for e in expect)):
        raise ValueError('red expect must be up to %d short single-line names' % MAX_EXPECT)
    return {'tests': list(tests), 'expect': list(expect)}


def report_path(run_id):
    if not isinstance(run_id, str) or not RUN_ID.fullmatch(run_id):
        raise ValueError('red run identity must be a controller run id')
    return '.test-tmp/red/%s.json' % run_id


def argv(spec, run_id):
    """The one command a RED check may run, built from validated data only."""
    return ['make', 'test-red', 'P=' + ' '.join(spec['tests']), 'RED_REPORT=' + report_path(run_id)]


def is_test_path(path):
    return isinstance(path, str) and bool(TEST_PATH.fullmatch(path))


def _refuse(reason, detail=''):
    return {'ok': False, 'reason': reason, 'detail': detail}


def evaluate(spec, text, exit_code):
    """Accept only a failing assertion of the declared tests. Infra, collection errors, green and stray runs are refused."""
    import json
    try:
        report = json.loads(text) if isinstance(text, str) and text.strip() else None
    except ValueError:
        report = None
    if not isinstance(report, dict) or not isinstance(report.get('testResults'), list):
        return _refuse('no_report', 'the test runner produced no readable JSON report')
    if type(exit_code) is not int:
        return _refuse('infra', 'no exit status')
    if exit_code == 0:
        return _refuse('green', 'the tests pass; nothing is RED')
    results = report['testResults']
    if not results or not report.get('numTotalTests'):
        return _refuse('no_tests', 'no tests were found')
    files = {}
    for entry in results:
        name = entry.get('name') if isinstance(entry, dict) else None
        if not isinstance(name, str):
            return _refuse('no_report', 'malformed test result')
        files[name.split('/repo/', 1)[1] if '/repo/' in name else name] = entry
    declared = set(spec['tests'])
    foreign = sorted(set(files) - declared)
    if foreign:
        return _refuse('foreign_files', 'unexpected test files ran: ' + ', '.join(foreign[:3]))
    missing = sorted(declared - set(files))
    if missing:
        return _refuse('missing_test_file', 'declared test file was not run: ' + ', '.join(missing[:3]))
    failed, collected = [], 0
    for file in sorted(files):
        assertions = files[file].get('assertionResults')
        if not isinstance(assertions, list) or not assertions:
            return _refuse('no_tests_in_file', '%s collected no tests (import, syntax or setup error)' % file)
        collected += len(assertions)
        for item in assertions:
            status = item.get('status')
            if status in SKIPPED:
                return _refuse('skipped_tests', '%s has a skipped/todo test' % file)
            if status == 'failed':
                failed.append((file, item))
    if not failed:
        return _refuse('infra', 'the runner failed but no test failed')
    for file, item in failed:
        messages = item.get('failureMessages')
        if (not isinstance(messages, list) or not messages
                or not all(isinstance(m, str) and m.lstrip().startswith('AssertionError') for m in messages)):
            return _refuse('not_assertion', '%s: %s failed without an assertion' % (file, str(item.get('fullName'))[:80]))
    names = [str(item.get('fullName') or item.get('title') or '') for _, item in failed]
    absent = [e for e in spec.get('expect', []) if not any(e in n for n in names)]
    if absent:
        return _refuse('expected_missing', 'no failing test names the expected behavior: ' + '; '.join(absent[:3]))
    return {'ok': True, 'collected': collected, 'passed': collected - len(failed),
            'failed': [{'file': file, 'name': str(item.get('fullName') or item.get('title') or '')[:300],
                        'message_sha256': digest('\n'.join(item['failureMessages']).encode())}
                       for file, item in failed]}


def write_error(phase, receipt):
    """Receipt of the test-only stage (`red_write`)."""
    spec = phase['red']
    if (not isinstance(receipt.get('head_sha'), str) or not SHA.fullmatch(receipt['head_sha'])
            or receipt.get('verified_light') is not True):
        return 'test-only writer did not supply verification evidence'
    changed = receipt.get('changed_files')
    if (not isinstance(changed, list) or not all(isinstance(p, str) and in_scope(p, phase['allowed_paths'])
                                                  and is_test_path(p) for p in changed)):
        return 'test-only stage changed files that are not tests inside the phase scope'
    files = receipt.get('test_files')
    if (not isinstance(files, dict) or set(files) != set(spec['tests'])
            or not all(isinstance(h, str) and HASH.fullmatch(h) for h in files.values())):
        return 'test-only stage must leave every declared RED test file'
    if not isinstance(receipt.get('snapshot_sha256'), str) or not HASH.fullmatch(receipt['snapshot_sha256']):
        return 'test-only stage lacks the tree snapshot hash'
    return None


def check_error(state, job, phase, receipt):
    """Receipt of the RED check (`red_check`): bound to this job/run, to the exact test-only head/snapshot/files, to the
    fixed command in the lane's own Compose project, and never a replay of earlier evidence."""
    spec = phase['red']
    written = state['jobs'][phase['id'] + ':red_write']
    base = written.get('receipt') or {}
    if written.get('status') != 'done' or not base:
        return 'red check without a finished test-only stage'
    if (receipt.get('phase') != phase['id'] or receipt.get('job_id') != job['id'] or receipt.get('run_id') != job.get('run_id')
            or receipt.get('write_run_id') != written.get('run_id')):
        return 'red evidence is not bound to this phase/job/run and its test-only stage'
    if (receipt.get('head_sha') != base.get('head_sha') or receipt.get('snapshot_sha256') != base.get('snapshot_sha256')
            or receipt.get('test_files') != base.get('test_files')):
        return 'red evidence is stale: head/snapshot/test files differ from the test-only stage'
    project = receipt.get('compose_project')
    if (receipt.get('command') != COMMAND or not isinstance(project, str) or not project
            or project.lower() == 'spamkt'):
        return 'red evidence was not produced by the fixed command in the lane\'s own Compose project'
    code = receipt.get('exit_code')
    if type(code) is not int or code == 0:
        return 'red evidence is a green or unfinished run'
    for key in ('report_sha256', 'log_sha256'):
        if not isinstance(receipt.get(key), str) or not HASH.fullmatch(receipt[key]):
            return 'red evidence lacks the %s' % key
    failed, tests = receipt.get('failed_tests'), set(spec['tests'])
    if (type(receipt.get('collected')) is not int or receipt['collected'] <= 0 or not isinstance(failed, list) or not failed
            or not all(isinstance(f, dict) and f.get('file') in tests and isinstance(f.get('name'), str)
                       and isinstance(f.get('message_sha256'), str) and HASH.fullmatch(f['message_sha256']) for f in failed)):
        return 'red evidence lacks failing declared tests'
    for rid, other in state.get('receipts', {}).items():
        if rid != job.get('run_id') and isinstance(other, dict) and (
                other.get('log_sha256') == receipt['log_sha256'] or other.get('report_sha256') == receipt['report_sha256']):
            return 'red evidence replays the log or report of an earlier run'
    return None


def implementation_error(state, phase, receipt):
    """The implementation writer must attest the RED tests are exactly the ones the check ran."""
    checked = state['jobs'][phase['id'] + ':red_check']
    proof = checked.get('receipt') or {}
    if (checked.get('status') != 'done' or receipt.get('red') !=
            {'run_id': checked.get('run_id'), 'test_files': proof.get('test_files')}):
        return 'implementation does not attest the validated RED tests unchanged'
    return None
