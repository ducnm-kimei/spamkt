"""B1 follow-up: the dev-publication boundary protects the ACTUAL target argv, not only the enclosing COOK2_SPRINT.

A legacy sprint coordinator exports COOK2_SPRINT=S11 and then calls `ship.sh S11-01 ...` / `finish.sh S11-01 ...`. Before this
guard, cook2_trial_init (common.sh) looked only at COOK2_SPRINT, so a registered candidate-branch trial S11-01 shipped a PR
against dev. Every test runs the real helpers against an isolated fixture (throw-away git repo, bare local origin, fake `gh`
and `claude`): nothing here publishes anything real.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest

from jev import production
import test_jev_isolation as iso
import test_jev_production as prod
import test_jev_trial as tt
from jev_prodfix import sh

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
PY = shutil.which('python3') or sys.executable
SHIP = ['bash', 'scripts/workflow-stable/ship.sh']
FINISH = ['bash', 'scripts/workflow-stable/finish.sh']


class Fixture(tt.TrialBase):
    """Reuses the isolation fixtures of B1 (TrialBoundary) without re-running its tests."""
    registered = iso.TrialBoundary.registered

    def env(self, w, sprint, **extra):
        env = {k: v for k, v in w.env.items() if not k.startswith(('COOK2_', 'WFC_'))}
        env.update(extra)
        if sprint is not None:
            env['COOK2_SPRINT'] = sprint
        return env

    def ship(self, w, target, env):
        return subprocess.run([*SHIP, target, w.phase_id, 'docs: note', 'summary', 'review', 'n/a', '0'], cwd=w.root, env=env,
                              capture_output=True, text=True, timeout=120)

    def finish(self, w, target, env):
        env = {**env, 'COOK2_GATE': '--auto R3', 'COOK2_REVIEWED': 'a' * 40}
        return subprocess.run([*FINISH, target, w.phase_id, '1', 'review text'], cwd=w.root, env=env,
                              capture_output=True, text=True, timeout=120)

    def nothing_published(self, w, result):
        self.assertEqual((w.gh_calls('pr', 'create'), w.remote_branch()), ([], None), result.stdout + result.stderr)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('trial', result.stderr)


class RegisteredTrialShipByTargetArgv(Fixture):
    def test_ship_of_a_registered_trial_is_refused_whatever_enclosing_sprint_the_coordinator_exports(self):
        for name, sprint in (('enclosing_sprint', 'S11'), ('other_sprint', 'S12'), ('other_task', 'S12-01')):
            with self.subTest(name):
                w = self.tworld()
                self.registered(w, 'off')
                w.write(tt.NOTE)
                self.nothing_published(w, self.ship(w, w.target, self.env(w, sprint)))

    def test_ship_refuses_by_the_sticky_config_alone_under_an_enclosing_sprint(self):
        w = self.tworld()
        self.registered(w, 'off')
        (w.directory / production.REGISTRATION).unlink()
        w.write(tt.NOTE)
        self.nothing_published(w, self.ship(w, w.target, self.env(w, 'S11')))

    def test_ship_refuses_by_the_publication_registration_alone_under_an_enclosing_sprint(self):
        w = self.tworld()
        self.registered(w, 'off')
        (w.root / '.cook2' / w.target / 'trial' / 'config.json').unlink()
        w.write(tt.NOTE)
        self.nothing_published(w, self.ship(w, w.target, self.env(w, 'S11')))

    def test_finish_of_a_registered_trial_is_refused_before_any_gh_call(self):
        for name, sprint in (('enclosing_sprint', 'S11'), ('other_sprint', 'S12')):
            with self.subTest(name):
                w = self.tworld()
                self.registered(w, 'off')
                result = self.finish(w, w.target, self.env(w, sprint))
                self.assertEqual(w.gh_calls(), [], result.stdout + result.stderr)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('trial', result.stderr)


class ProductionCompatibility(Fixture):
    def test_a_production_task_still_ships_under_an_enclosing_sprint(self):
        w = self.world(target='S9-01')
        w.write(prod.NOTE if hasattr(prod, 'NOTE') else tt.NOTE)
        result = self.ship(w, w.target, self.env(w, 'S9'))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1, result.stdout + result.stderr)
        self.assertIsNotNone(w.remote_branch())

    def test_a_production_task_finish_passes_the_trial_boundary_under_an_enclosing_sprint(self):
        w = self.world(target='S9-01')
        result = self.finish(w, w.target, self.env(w, 'S9'))
        # the fake PR does not exist: it must fail at the first gh call, i.e. AFTER the boundary let a production task through
        self.assertEqual([c['argv'][:2] for c in w.gh_calls()][:1], [['pr', 'view']], result.stdout + result.stderr)
        self.assertNotIn('registered candidate-branch trial', result.stderr)


class ValidatedTrialContextBindsItsTarget(Fixture):
    def context_env(self, w, sprint):
        return self.env(w, sprint, COOK2_TRIAL_GRANT=str(self.tgrant(w)), COOK2_TRIAL_BASE=w.trial_branch,
                        COOK2_TRIAL_TOOLING=w.tooling_sha, COOK2_PR_BASE=w.trial_branch)

    def test_control_the_validated_context_ships_its_own_task_against_the_feature_base(self):
        w = self.tworld()
        self.registered(w, 'active')
        w.write(tt.NOTE)
        result = self.ship(w, w.target, self.context_env(w, w.target))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        creates = w.gh_calls('pr', 'create')
        self.assertEqual(len(creates), 1)
        self.assertIn(w.trial_branch, creates[0]['argv'])

    def test_a_validated_context_cannot_ship_or_finish_another_task(self):
        w = self.tworld()
        self.registered(w, 'active')
        w.write(tt.NOTE)
        env = self.context_env(w, w.target)
        for command, result in (('ship', self.ship(w, tt.T2, env)), ('finish', self.finish(w, tt.T2, env))):
            with self.subTest(command):
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((w.gh_calls('pr', 'create'), w.remote_branch()), ([], None))
        self.assertEqual(w.gh_calls(), [])


class ExplicitFlowOffOfARegistrationOnlyTrial(Fixture):
    def start(self, w, flow):
        env = {**w.env, 'WFC_FLOW': flow}
        env.pop('WFC_TRIAL_GRANT', None)
        command = ('SRC="$1"; MAIN="$2"; WT="$3"; TARGET="$4"; . "$1/scripts/wfcoc/trial-runner.sh"; '
                   'trial_runner_start; echo "rc=$?"')
        return subprocess.run(['bash', '-c', command, 'fixture', str(REPO), str(w.main), str(w.root), w.target],
                              env=env, capture_output=True, text=True, timeout=120)

    def registration_only(self):
        w = self.tworld()
        self.registered(w, 'active')
        (w.root / '.cook2' / w.target / 'trial' / 'config.json').unlink()   # only mode=trial publication-registration.json remains
        self.assertIn('"mode": "trial"', (w.directory / production.REGISTRATION).read_text().replace('":"', '": "'))
        return w

    def test_explicit_flow_off_is_refused_for_a_publication_registered_trial_without_sticky_config(self):
        w = self.registration_only()
        marker = w.root / '.cook2' / w.target / 'flow'
        result = self.start(w, '0')
        self.assertNotIn('rc=0', result.stdout, result.stdout + result.stderr)
        self.assertEqual(marker.read_text(), 'wfcoc\n')

    def test_the_probe_never_returns_a_publication_registered_trial_to_the_legacy_coordinator(self):
        w = self.registration_only()
        state = w.directory / 'state.json'
        state.rename(state.with_suffix('.moved'))     # registration exists, Jev state is missing
        env = {k: v for k, v in w.env.items() if not k.startswith(('WFC_', 'COOK2_'))
               and k not in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE')}
        # Active Jev refuses to start without a key (jev_require_key): give it a fake one, never the host's.
        key = w.root.parent / 'jev-test.env'
        key.write_text("export TYPESAFE_API_KEY='test-not-a-key'\n")
        key.chmod(0o600)
        env['TYPESAFE_API_KEY_FILE'] = str(key)
        command = ('SRC="$1"; WT="$2"; TARGET="$3"; DIR="$4"; . "$1/scripts/wfcoc/jev-runner.sh"; jev_runner_probe; echo "rc=$?"')
        out = w.root / '.cook2' / w.target
        result = subprocess.run(['bash', '-c', command, 'fixture', str(REPO), str(w.root), w.target, str(out)],
                                env=env, capture_output=True, text=True, timeout=120)
        self.assertEqual(result.stdout.strip().splitlines()[-1] if result.stdout else '', 'rc=10',
                         'a registered trial must stay controller-owned (10), never legacy (0): ' + result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
