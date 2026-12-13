"""The trusted finish entrypoint independently binds trial publication to the actual PR base.

Real Git, finish.sh, trial context and grant validation; only GitHub and the gate verdict
are external fixtures. A permissive gate cannot redirect a trial into another base.
"""
import json
import subprocess
from unittest.mock import patch

import test_jev_trial as trial
from jev_prodfix import World, sh


class TrialFinishBaseBinding(trial.TrialBase):
    helper_env = trial.TrialHelpers.helper_env
    trial_ship = trial.TrialHelpers.trial_ship
    approve = trial.TrialHelpers.approve

    def permissive_world(self, retarget=False):
        original = World._seed

        def seed(w):
            original(w)
            gate = '#!/usr/bin/env bash\n'
            if retarget:
                gate += '''python3 - <<'PY'
import json, os
from pathlib import Path
p = Path(os.environ['HOME']).parent / 'bin/gh-state.json'
s = json.loads(p.read_text())
s['prs'][0]['base'] = 'dev'
p.write_text(json.dumps(s))
PY
'''
            gate += 'echo "OK #$1 R3 fixture"\n'
            (w.main / 'scripts/cook-merge-check.sh').write_text(gate)
            sh('git', 'add', '-A', cwd=w.main, env=w.env)
            sh('git', 'commit', '-q', '-m', 'fixture gate verdict', cwd=w.main, env=w.env)

        with patch.object(World, '_seed', seed):
            return self.tworld()

    def finish(self, w, head):
        env = self.helper_env(w, COOK2_GATE='--auto R3', COOK2_REVIEWED=head, COOK2_NO_MERGE=None)
        return subprocess.run(['bash', 'scripts/workflow-stable/finish.sh', w.target, w.phase_id, '1', 'review text'],
                              cwd=w.root, env=env, capture_output=True, text=True, timeout=60)

    def test_wrong_trial_pr_base_is_refused_even_when_the_gate_would_accept(self):
        for base in ('dev', 'main', 'feat/unrelated'):
            with self.subTest(base=base):
                w = self.permissive_world()
                pr = self.trial_ship(w)
                head = self.approve(w, pr)
                sh('git', '--git-dir', str(w.bare), 'update-ref', 'refs/heads/' + base, w.remote_dev(), env=w.env)
                file = w.bin / 'gh-state.json'
                state = json.loads(file.read_text())
                state['prs'][0]['base'] = base
                file.write_text(json.dumps(state))
                result = self.finish(w, head)
                self.assertEqual(w.gh_calls('pr', 'merge'), [], result.stdout + result.stderr)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('base', result.stderr)

    def test_trial_pr_retargeted_during_gate_is_refused_before_merge(self):
        w = self.permissive_world(retarget=True)
        pr = self.trial_ship(w)
        head = self.approve(w, pr)
        result = self.finish(w, head)
        self.assertEqual(w.gh_calls('pr', 'merge'), [], result.stdout + result.stderr)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('base', result.stderr)
