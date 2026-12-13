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
        self.assertTrue((self.root / '.cook2/S9/jev-decisions.md').read_text().startswith('## S9-01'))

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


if __name__ == '__main__':
    unittest.main()
