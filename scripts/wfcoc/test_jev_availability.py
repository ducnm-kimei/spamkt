"""Model-recovery stage 2 (13/12/2026): classification of one failed model invocation and its durable availability fact.

Trusted evidence only: Claude's own final result object (is_error + api_error_status) or the OpenCode wrapper's out-of-band
failure record; never model prose, tool output, a quoted JSON inside text or the shared human log. Facts are ordinary Store events
(id model-availability:<run>:<attempt>), written only when Jev is enabled, idempotent, with no prompt/prose/credentials.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from jev import availability
from jev.state import Conflict, Store

HERE = Path(__file__).resolve().parent
NOW = 1_800_000_000.0


def result_line(**fields):
    base = {"type": "result", "subtype": "success", "is_error": False, "result": "ok"}
    return json.dumps({**base, **fields})


class Classification(unittest.TestCase):
    def claude(self, text, rc=1):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "stdout"
            file.write_text(text)
            return availability.classify_attempt("claude", rc, stdout_file=str(file))

    def test_success_exit_is_always_success_whatever_the_prose_says(self):
        text = result_line(result="usage limit reached, rate limit, 429 Too Many Requests, quota exceeded")
        self.assertEqual(self.claude(text, rc=0)["failure_class"], "success")

    def test_claude_error_result_with_usage_limit_is_quota(self):
        got = self.claude(result_line(is_error=True, api_error_status=429, result="You have hit your usage limit; resets 3pm"))
        self.assertEqual((got["failure_class"], got["http_status"]), ("quota", 429))

    def test_claude_old_style_limit_message_without_status_is_quota_only_for_an_error_result(self):
        self.assertEqual(self.claude(result_line(is_error=True, result="Claude AI usage limit reached|1700000000"))["failure_class"], "quota")

    def test_plain_rate_limit_and_5xx_are_transient_never_exhaustion(self):
        for status in (429, 500, 503, 529):
            got = self.claude(result_line(is_error=True, api_error_status=status, result="API Error: %d overloaded" % status))
            self.assertEqual(got["failure_class"], "transient", status)
        self.assertEqual(self.claude(result_line(is_error=True, result="fetch failed: ECONNRESET"))["failure_class"], "transient")

    def test_error_without_known_signature_is_execution(self):
        self.assertEqual(self.claude(result_line(is_error=True, subtype="error_max_turns", result="Reached max turns, budget used up"))["failure_class"], "execution")

    def test_prose_of_a_failed_run_is_not_evidence(self):
        # no result object at all (killed, crashed): limit words in plain output prove nothing
        self.assertEqual(self.claude("usage limit reached\n429 Too Many Requests\n")["failure_class"], "execution")
        # a success result that merely quotes an error object, and a line that is not a top-level result object
        quoted = result_line(result=json.dumps({"type": "result", "is_error": True, "api_error_status": 429}))
        self.assertEqual(self.claude(quoted)["failure_class"], "execution")
        inner = json.dumps({"type": "text", "text": result_line(is_error=True, api_error_status=429, result="usage limit")})
        self.assertEqual(self.claude(inner)["failure_class"], "execution")

    def test_time_limit_is_timeout_and_needs_reconciliation(self):
        got = self.claude(result_line(is_error=True, api_error_status=429, result="usage limit"), rc=124)
        self.assertEqual(got["failure_class"], "timeout")
        self.assertTrue(got["reconcile_required"])

    def test_opencode_failure_record_is_the_only_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "failure"
            file.write_text(json.dumps({"provider": "opencode-go", "kind": "quota", "http_status": 429}) + "\n")
            self.assertEqual(availability.classify_attempt("opencode", 1, failure_file=str(file))["failure_class"], "quota")
            file.write_text(json.dumps({"kind": "rate"}) + "\n")
            self.assertEqual(availability.classify_attempt("opencode", 1, failure_file=str(file))["failure_class"], "transient")
            file.write_text(json.dumps({"kind": "transient", "http_status": 503}) + "\n")
            self.assertEqual(availability.classify_attempt("opencode", 1, failure_file=str(file))["failure_class"], "transient")
            file.write_text(json.dumps({"kind": "no-route"}) + "\n")
            self.assertEqual(availability.classify_attempt("opencode", 1, failure_file=str(file))["failure_class"], "execution")
            file.write_text("opencode error: You have hit your usage limit\n{not json}\n[]\n")
            self.assertEqual(availability.classify_attempt("opencode", 1, failure_file=str(file))["failure_class"], "execution")
            self.assertEqual(availability.classify_attempt("opencode", 1, failure_file=str(Path(directory) / "missing"))["failure_class"], "execution")
            file.write_text(json.dumps({"kind": "quota"}) + "\n")
            self.assertEqual(availability.classify_attempt("opencode", 0, failure_file=str(file))["failure_class"], "success")
            self.assertEqual(availability.classify_attempt("opencode", 124, failure_file=str(file))["failure_class"], "timeout")

    def test_codex_dispatch_runs_exact_model_and_emits_native_result(self):
        import os
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake = root/'codex'
            fake.write_text('#!/usr/bin/env python3\nimport sys,json\n'
                'assert sys.argv[1:4] == ["exec", "--json", "--model"]\n'
                'assert sys.argv[4] == "gpt-6.2-sol"\n'
                'assert sys.stdin.read() == "quota recovery"\n'
                'print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"progress"}}))\n'
                'print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"done"}}))\n')
            fake.chmod(0o700)
            env = {**os.environ, 'WFC_PROVIDER': 'codex', 'WFC_MODEL': 'gpt-6.2-sol',
                   'WFC_CODEX_BIN': str(fake)}
            result = subprocess.run(['bash', str(Path(__file__).parent/'dispatch.sh'),
                'brainstorm', '--complexity', 'low', '--prompt', 'quota recovery', '--log', str(root/'log')],
                cwd=root, env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('"result": "done"', (root/'log').read_text())

    def test_codex_turn_failed_event_is_typed_quota_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "events.jsonl"
            file.write_text(json.dumps({"type": "turn.failed", "error": {
                "message": "You have hit your usage limit", "http_status": 429}}) + "\n")
            got = availability.classify_attempt("codex", 1, stdout_file=str(file))
            self.assertEqual((got["failure_class"], got["reason"], got["http_status"]),
                             ("quota", "usage_limit", 429))

    def test_codex_model_or_tool_prose_is_not_quota_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "events.jsonl"
            file.write_text(json.dumps({"type": "item.completed", "item": {
                "type": "agent_message", "text": "usage limit reached"}}) + "\n")
            self.assertEqual(availability.classify_attempt("codex", 1, stdout_file=str(file))["failure_class"],
                             "execution")


class LeaderReserve(unittest.TestCase):
    def test_reserved_go_capacity_blocks_every_go_worker_model_but_not_leader(self):
        state = {'events': {'reserve': {'payload': {'kind': 'model_availability', 'failure_class': 'quota',
            'provider': 'opencode-go', 'model': 'glm-5.3', 'observed_at': 100, 'expires_at': 200,
            'reason': 'leader_reserve'}}}}
        workers = availability.unavailable_facts(state, 110)
        self.assertIn(('opencode-go', 'glm-5.3'), workers)
        self.assertIn(('opencode-go', 'deepseek-v4.1-flash'), workers)
        self.assertEqual(availability.unavailable_facts(state, 110, purpose='leader'), {})

    def test_preflight_can_bind_a_shared_reserve_fact_to_the_other_go_model(self):
        from jev import quota
        from jev.state import Store
        with tempfile.TemporaryDirectory() as directory:
            Store(directory).event('glm-reserve', {'kind': 'model_availability', 'failure_class': 'quota',
                'provider': 'opencode-go', 'backend': 'opencode', 'model': 'glm-5.3', 'role': 'brainstorm',
                'observed_at': 100, 'expires_at': 200, 'reason': 'leader_reserve'})
            quota.bind_preflight(directory, directory, 'job1', 'run1', 'brainstorm',
                [{'provider': 'opencode-go', 'model': 'deepseek-v4.1-flash'}], 110)
            fact = quota.failure(directory, 'job1', 'run1')['availability']
            self.assertEqual(fact['model'], 'deepseek-v4.1-flash')
            self.assertEqual(fact['source_model'], 'glm-5.3')

    def test_reserved_receipt_is_typed_separately_from_provider_exhaustion(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory)/'failure'
            file.write_text(json.dumps({'kind': 'reserve', 'http_status': 429}))
            result = availability.classify_attempt('opencode', 1, failure_file=str(file))
            self.assertEqual(result['reason'], 'leader_reserve')


class Recording(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name) / "state"
        self.state.mkdir()
        self.saved = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith("WFC_")}
        self.addCleanup(os.environ.update, self.saved)

    def configure(self, mode="active"):
        (self.state / "config.json").write_text(json.dumps({"schema_version": 1, "mode": mode, "scopes": ["code_model"]}))

    def fact(self, **extra):
        return {"provider": "opencode-go", "backend": "opencode", "model": "glm-5.3", "role": "code",
                "failure_class": "quota", "reason": "usage_limit", "http_status": 429, "never_downgrade": False,
                "pinned": False, "blocked": False, "reconcile_required": False, **extra}

    def events(self):
        return Store(self.state).read()["events"]

    def test_disabled_writes_nothing(self):
        for mode in ("off",):
            self.configure(mode)
            self.assertEqual(availability.record(self.state, "r1", 1, self.fact(), now=NOW), "disabled")
        self.assertFalse((self.state / "state.json").exists())
        self.assertEqual(availability.record(self.temp.name + "/none", "r1", 1, self.fact(), now=NOW), "disabled")
        self.assertFalse(os.path.exists(self.temp.name + "/none"))

    def test_record_is_an_informational_acked_event_without_prose(self):
        self.configure()
        self.assertEqual(availability.record(self.state, "r1", 1, self.fact(prompt="SECRET", log="You have hit"), now=NOW), "recorded")
        (event_id, event), = self.events().items()
        self.assertEqual(event_id, "model-availability:r1:1")
        self.assertEqual(event["status"], "acked")
        p = event["payload"]
        self.assertEqual((p["kind"], p["failure_class"], p["provider"], p["model"], p["role"], p["attempt"]),
                         ("model_availability", "quota", "opencode-go", "glm-5.3", "code", 1))
        self.assertEqual(p["observed_at"], NOW)
        self.assertEqual(p["expires_at"], NOW + availability.HOLD_S)
        self.assertEqual(p["expiry_source"], "default_hold")
        self.assertNotIn("SECRET", json.dumps(self.events()))
        self.assertNotIn("You have hit", json.dumps(self.events()))

    def test_only_quota_carries_an_expiry(self):
        self.configure()
        availability.record(self.state, "r1", 1, self.fact(failure_class="transient", reason="server_error"), now=NOW)
        self.assertNotIn("expires_at", self.events()["model-availability:r1:1"]["payload"])

    def test_actionable_facts_stay_pending_and_never_become_cases(self):
        self.configure()
        availability.record(self.state, "r1", 1, self.fact(never_downgrade=True), now=NOW)
        availability.record(self.state, "r1", 2, self.fact(failure_class="timeout", reconcile_required=True, reason="time_limit"), now=NOW)
        availability.record(self.state, "r1", 3, self.fact(blocked=True), now=NOW)
        availability.record(self.state, "r1", 4, self.fact(pinned=True), now=NOW)
        status = {k: v["status"] for k, v in self.events().items()}
        self.assertEqual(set(status.values()), {"pending"}, status)
        self.assertTrue(self.events()["model-availability:r1:2"]["payload"]["reconcile_required"])
        self.assertNotIn("cases", Store(self.state).read())

    def test_idempotent_per_run_and_attempt_and_conflict_on_different_facts(self):
        self.configure()
        first = availability.record(self.state, "r1", 1, self.fact(), now=NOW)
        again = availability.record(self.state, "r1", 1, self.fact(), now=NOW + 50)   # a retried report: same fact, later clock
        self.assertEqual((first, again), ("recorded", "exists"))
        self.assertEqual(len(self.events()), 1)
        self.assertEqual(self.events()["model-availability:r1:1"]["payload"]["observed_at"], NOW)
        with self.assertRaises(Conflict):
            availability.record(self.state, "r1", 1, self.fact(model="deepseek-v4.1-flash"), now=NOW)

    def test_invalid_input_is_refused(self):
        self.configure()
        for bad in (self.fact(failure_class="success"), self.fact(failure_class="weird"), self.fact(provider="a b"), self.fact(model="")):
            with self.assertRaises(ValueError):
                availability.record(self.state, "r1", 1, bad, now=NOW)
        with self.assertRaises(ValueError):
            availability.record(self.state, "bad run id", 1, self.fact(), now=NOW)

    def test_unavailable_reads_only_unexpired_quota_of_that_provider_and_model(self):
        self.configure()
        availability.record(self.state, "r1", 1, self.fact(), now=NOW)
        availability.record(self.state, "r2", 1, self.fact(model="deepseek-v4.1-flash", failure_class="transient"), now=NOW)
        availability.record(self.state, "r3", 1, self.fact(provider="claude", backend="claude", model="sonnet", failure_class="timeout"), now=NOW)
        self.assertEqual(set(availability.unavailable(self.state, NOW + 60)), {("opencode-go", "glm-5.3")})
        self.assertEqual(availability.unavailable(self.state, NOW + availability.HOLD_S + 1), {})

    def test_cli_classify_and_record_round_trip(self):
        self.configure()
        script = str(HERE / "jev" / "availability.py")
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory) / "stdout"
            out.write_text(result_line(is_error=True, api_error_status=429, result="You have hit your usage limit"))
            words = subprocess.run([sys.executable, "-I", script, "classify", "--backend", "claude", "--rc", "1", "--stdout-file", str(out)],
                                   capture_output=True, text=True, timeout=30, cwd=directory)
            self.assertEqual((words.returncode, words.stdout.split()), (0, ["quota", "usage_limit", "429", "-"]), words.stderr)
            args = [sys.executable, "-I", script, "record", "--state-dir", str(self.state), "--run-id", "r9", "--attempt", "1",
                    "--provider", "claude", "--backend", "claude", "--model", "sonnet", "--role", "code", "--class", "quota",
                    "--reason", "usage_limit", "--http-status", "429", "--never-downgrade", "0", "--pinned", "0", "--blocked", "0", "--reconcile", "0"]
            done = subprocess.run(args, capture_output=True, text=True, timeout=30, cwd=directory)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("model-availability:r9:1", self.events())
            broken = subprocess.run(args[:-1] + ["maybe"], capture_output=True, text=True, timeout=30, cwd=directory)
            self.assertNotEqual(broken.returncode, 0)


class ProviderReset(unittest.TestCase):
    """A hold ends at the provider's own reset time, and the owner can clear it (S22-01, 17/12/2026)."""
    SAIGON_3AM = 1_800_000_000.0   # any instant; the tests below compute the expected epoch with the same zone

    def at(self, hour, minute=0, day_offset=0):
        import datetime, zoneinfo
        tz = zoneinfo.ZoneInfo("Asia/Saigon")
        base = datetime.datetime.fromtimestamp(self.SAIGON_3AM, tz)
        return (base.replace(hour=hour, minute=minute, second=0, microsecond=0) + datetime.timedelta(days=day_offset)).timestamp()

    def test_parses_the_claude_message_and_picks_the_next_occurrence(self):
        got = availability.parse_reset("You've hit your 5-hour limit \u00b7 resets 5pm (Asia/Saigon)", self.SAIGON_3AM)
        self.assertEqual(got, self.at(17))
        self.assertGreater(got, self.SAIGON_3AM)

    def test_a_time_already_past_today_means_tomorrow(self):
        import datetime, zoneinfo
        now = datetime.datetime.fromtimestamp(self.SAIGON_3AM, zoneinfo.ZoneInfo("Asia/Saigon")).replace(hour=18).timestamp()
        self.assertEqual(availability.parse_reset("resets 5pm (Asia/Saigon)", now), self.at(17, day_offset=1))

    def test_minutes_and_24_hour_clock(self):
        self.assertEqual(availability.parse_reset("resets 9:30pm (Asia/Saigon)", self.SAIGON_3AM), self.at(21, 30))
        self.assertEqual(availability.parse_reset("resets 21:30 (Asia/Saigon)", self.SAIGON_3AM), self.at(21, 30))

    def test_unparsable_or_foreign_text_gives_none(self):
        for text in ("usage limit reached", "resets 13pm (Asia/Saigon)", "resets 5pm (Not/AZone)", "resets 99:00 (Asia/Saigon)", None, 7):
            self.assertIsNone(availability.parse_reset(text, self.SAIGON_3AM), text)

    def test_claude_failure_carries_reset_at_only_for_quota(self):
        quota = json.dumps({"type": "result", "is_error": True, "api_error_status": 429,
                            "result": "You've hit your 5-hour limit \u00b7 resets 5pm (Asia/Saigon)"})
        got = availability.claude_failure(quota)
        self.assertEqual(got["failure_class"], "quota")
        self.assertGreater(got["reset_at"], 0)
        other = json.dumps({"type": "result", "is_error": True, "api_error_status": 500, "result": "boom resets 5pm (Asia/Saigon)"})
        self.assertNotIn("reset_at", availability.claude_failure(other))

    def test_classify_cli_prints_the_reset_epoch_as_a_fourth_word(self):
        with tempfile.TemporaryDirectory() as directory:
            f = Path(directory) / "out"
            f.write_text(json.dumps({"type": "result", "is_error": True, "api_error_status": 429,
                                     "result": "You've hit your 5-hour limit \u00b7 resets 5pm (Asia/Saigon)"}))
            run = subprocess.run([sys.executable, "-I", str(HERE / "jev" / "availability.py"), "classify", "--backend", "claude",
                                  "--rc", "1", "--stdout-file", str(f)], capture_output=True, text=True, timeout=30)
            words = run.stdout.split()
            self.assertEqual(words[:3], ["quota", "usage_limit", "429"], run.stderr)
            self.assertTrue(words[3].isdigit())
            f.write_text(result_line(is_error=True, api_error_status=429, result="You have hit your usage limit"))
            run = subprocess.run([sys.executable, "-I", str(HERE / "jev" / "availability.py"), "classify", "--backend", "claude",
                                  "--rc", "1", "--stdout-file", str(f)], capture_output=True, text=True, timeout=30)
            self.assertEqual(run.stdout.split(), ["quota", "usage_limit", "429", "-"])


class ResetHoldAndClear(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name) / "jev"
        self.state.mkdir()
        (self.state / "config.json").write_text(json.dumps({"schema_version": 1, "mode": "active", "scopes": ["model"]}))

    def fact(self, **extra):
        return {"provider": "claude", "backend": "claude", "model": "sonnet", "role": "brainstorm", "failure_class": "quota",
                "reason": "usage_limit", "http_status": 429, **extra}

    def payload(self, run="r1"):
        return Store(self.state).read()["events"]["model-availability:%s:1" % run]["payload"]

    def test_hold_ends_at_the_provider_reset_plus_a_minute(self):
        availability.record(self.state, "r1", 1, self.fact(reset_at=NOW + 3 * 3600), now=NOW)
        p = self.payload()
        self.assertEqual((p["expires_at"], p["expiry_source"]), (NOW + 3 * 3600 + availability.RESET_MARGIN_S, "provider_reset"))

    def test_a_reset_in_the_past_or_beyond_24h_is_ignored(self):
        for i, reset in enumerate((NOW - 10, NOW + 30 * 3600, float("nan"))):
            availability.record(self.state, "r%d" % (i + 2), 1, self.fact(reset_at=reset), now=NOW)
            p = self.payload("r%d" % (i + 2))
            self.assertEqual((p["expires_at"], p["expiry_source"]), (NOW + availability.HOLD_S, "default_hold"))

    def test_clear_expires_only_that_provider_and_keeps_leader_reserve(self):
        availability.record(self.state, "a", 1, self.fact(), now=NOW)
        availability.record(self.state, "b", 1, self.fact(provider="openai", backend="opencode", model="gpt-6.1-sol"), now=NOW)
        availability.record(self.state, "c", 1, self.fact(provider="claude", model="opus", reason="leader_reserve"), now=NOW)
        self.assertEqual(availability.clear(self.state, "claude", now=NOW + 10), 1)
        gone = availability.unavailable(self.state, NOW + 20)
        self.assertNotIn(("claude", "sonnet"), gone)
        self.assertIn(("openai", "gpt-6.1-sol"), gone)
        self.assertEqual(self.payload("a")["expiry_source"], "cleared_by_owner")
        self.assertEqual(availability.clear(self.state, "claude", now=NOW + 11), 0)   # idempotent

    def test_clear_one_model_and_rejects_bad_names(self):
        availability.record(self.state, "a", 1, self.fact(), now=NOW)
        self.assertEqual(availability.clear(self.state, "claude", "opus", now=NOW + 10), 0)
        self.assertEqual(availability.clear(self.state, "claude", "sonnet", now=NOW + 10), 1)
        with self.assertRaises(ValueError):
            availability.clear(self.state, "../x")


if __name__ == "__main__":
    unittest.main()
