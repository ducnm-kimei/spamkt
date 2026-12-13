"""Owner decision 14/12/2026: Jev answers brainstorm questions by the highest-confidence invariant-safe option."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from jev import planning  # noqa: E402


class FakeExecutor:
    def __init__(self, root):
        self.root = root
        self.directory = root / '.cook2/S9/jev'
        self.directory.mkdir(parents=True)


TASK = {'id': 'S9-01', 'complexity': 'high', 'risk': 'R3'}
BRAIN = {'analysis': 'a', 'unresolved_questions': ['Cache TTL?', 'Interface?']}


def option(answer, confidence, breaks=False):
    return {'answer': answer, 'confidence': confidence, 'breaks_invariant': breaks}


class Decide(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ex = FakeExecutor(self.root)
        self.run = self.root / 'run'
        self.run.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def decide(self, decisions):
        with patch.object(planning, 'model', lambda *a, **k: {'decisions': decisions}):
            return planning.decide(self.ex, TASK, 'brief', dict(BRAIN), self.run, {}, None)

    def test_the_highest_safe_option_is_taken_recorded_and_the_flow_continues(self):
        out = self.decide([
            {'options': [option('10 min', 70), option('none', 30)], 'chosen': '10 min', 'rationale': 'r',
             'owner_followup': ''},
            {'options': [option('real Zalo probe', 90, True), option('add to MessagingChannel', 65)],
             'chosen': 'add to MessagingChannel', 'rationale': 'title', 'owner_followup': 'check on test account'}])
        self.assertEqual(out['unresolved_questions'], [])
        self.assertEqual([d['confidence'] for d in out['decided_questions']], [70, 65])
        report = (self.root / '.cook2/S9/OWNER-REPORT.md').read_text()
        self.assertIn('Chọn (70%): 10 min', report)
        self.assertIn('real Zalo probe (90%, phạm bất biến)', report)
        self.assertIn('Chủ dự án kiểm sau: check on test account', report)
        self.assertIn('## S9-01', (self.root / '.cook2/S9/jev-decisions.md').read_text())

    def test_a_question_without_a_safe_option_at_the_floor_still_escalates(self):
        with self.assertRaisesRegex(ValueError, 'needs the owner'):
            self.decide([{'options': [option('a', 70)], 'chosen': 'a'},
                         {'options': [option('b', 40), option('c', 95, True)], 'chosen': 'b'}])
        self.assertFalse((self.root / '.cook2/S9/OWNER-REPORT.md').exists())

    def test_choosing_a_clearly_weaker_option_or_skipping_a_question_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'needs the owner'):
            self.decide([{'options': [option('a', 80), option('b', 55)], 'chosen': 'b'},
                         {'options': [option('c', 60)], 'chosen': 'c'}])
        with self.assertRaisesRegex(ValueError, 'every question'):
            self.decide([{'options': [option('a', 80)], 'chosen': 'a'}])

    def test_open_questions_and_options_without_the_invariant_flag_escalate(self):
        with self.assertRaisesRegex(ValueError, 'Q-31'):
            self.decide([{'options': [option('a', 80)], 'chosen': 'a', 'open_question': 'Q-31'},
                         {'options': [option('b', 80)], 'chosen': 'b'}])
        with self.assertRaisesRegex(ValueError, 'Q-31'):
            self.decide([{'options': [option('a', 80)], 'chosen': 'a', 'open_question': 'Q-31', 'blocks_task': True},
                         {'options': [option('b', 80)], 'chosen': 'b'}])

    def test_an_open_question_the_task_does_not_need_is_kept_out_of_scope_and_recorded(self):
        out = self.decide([{'options': [option('keep campaign lookup out of S9-01', 85)],
                            'chosen': 'keep campaign lookup out of S9-01', 'open_question': 'Q-50', 'blocks_task': False},
                           {'options': [option('b', 80)], 'chosen': 'b'}])
        self.assertEqual(out['unresolved_questions'], [])
        self.assertIn('Câu hỏi mở Q-50 của chủ dự án: KHÔNG trả lời', (self.root / '.cook2/S9/OWNER-REPORT.md').read_text())
        with self.assertRaisesRegex(ValueError, 'invariant flag'):
            self.decide([{'options': [{'answer': 'a', 'confidence': 90}], 'chosen': 'a'},
                         {'options': [option('b', 80)], 'chosen': 'b'}])

    def test_a_rerun_of_the_same_job_does_not_duplicate_the_report(self):
        ok = [{'options': [option('a', 80)], 'chosen': 'a'}, {'options': [option('b', 80)], 'chosen': 'b'}]
        self.decide(ok)
        self.decide(ok)
        self.assertEqual((self.root / '.cook2/S9/OWNER-REPORT.md').read_text().count('Chọn (80%): a'), 1)


class TwoTurnsInOneRun(unittest.TestCase):
    """The decision turn runs in the brainstorm job's run directory: its logs must never collide (create-only)."""

    def test_brainstorm_and_decision_turns_use_separate_create_only_files(self):
        from jev import semantic
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp)
            logs = []

            class Ex:
                def call(self, argv, env, log):
                    with log.open('x') as stream:   # the executor's real create-only contract
                        stream.write('')
                    logs.append(log.name)
                    out = argv[argv.index('--log') + 1]
                    Path(out).write_text(json.dumps({'type': 'result', 'result': '{"ok": true}'}) + '\n')
            semantic.model(Ex(), 'brainstorm', 'x', run, {})
            semantic.model(Ex(), 'brainstorm', 'y', run, {}, name='decide')
            self.assertEqual(logs, ['dispatch.log', 'decide-dispatch.log'])
            self.assertTrue((run / 'semantic.log').exists() and (run / 'decide.log').exists())


if __name__ == '__main__':
    unittest.main()
