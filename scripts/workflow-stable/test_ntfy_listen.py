"""Tests of the phone command parser (scripts/workflow-stable/ntfy-listen.py), run by make hooks-test. No network."""
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("ntfy_listen", os.path.join(HERE, "ntfy-listen.py"))
nl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(nl)
PIN = "483920"


def p(text, pin=PIN):
    return nl.parse(text, pin)


class Parse(unittest.TestCase):
    def test_read_only_commands_need_no_pin(self):
        self.assertEqual(p("status")[0], "run")
        self.assertEqual(p("prs")[0], "run")
        self.assertEqual(p("help")[0], "help")
        self.assertEqual(p("status", pin="")[0], "run")

    def test_changing_commands_need_the_pin(self):
        for c in ("merge 12", "stop S7", "restart S7-05", "start S7", "pause"):
            self.assertEqual(p(c)[0], "error", c)
            self.assertEqual(p(c + " 000000")[0], "error", c)
        self.assertEqual(p("merge 12 " + PIN), ("merge", "12"))
        self.assertEqual(p("stop S7 " + PIN), ("run", ["make", "cook2-stop", "T=S7"]))
        self.assertEqual(p("restart S7-05 " + PIN), ("run", ["scripts/workflow-stable/restart-runner.sh", "S7-05"]))
        self.assertEqual(p("pause " + PIN), ("run", ["make", "cook2-pause"]))

    def test_no_pin_configured_disables_changes(self):
        self.assertEqual(p("merge 12 x", pin="")[0], "error")
        self.assertEqual(p("stop S7 ", pin="")[0], "error")

    def test_start_modes(self):
        self.assertEqual(p("start S7 " + PIN)[1], ["make", "workflow-stable-bg", "T=S7"])
        self.assertEqual(p("start S7 oc " + PIN)[1], ["make", "workflow-stable-oc", "T=S7"])
        self.assertEqual(p("start S7 ocfull " + PIN)[1], ["make", "workflow-stable-ocfull", "T=S7"])
        self.assertEqual(p("start S7 claude " + PIN)[0], "error")

    def test_arguments_are_strict(self):
        for c in ("merge 12;rm -rf / ", "merge $(id) ", "merge 12 --owner ", "stop S7;ls ", "stop ../x ", "stop S7 S8 ",
                  "restart S7-05a-x ", "merge -1 ", "merge 1234567 ", "rm -rf / ", "merge ", "start "):
            self.assertEqual(p(c + PIN)[0], "error", c)

    def test_no_owner_merge_and_no_free_form(self):
        kind, payload = p("merge 12 " + PIN)
        self.assertEqual(kind, "merge")
        self.assertEqual(p("merge 12 --owner " + PIN)[0], "error")
        self.assertEqual(p("sh -c id")[0], "error")
        self.assertEqual(p("")[0], "error")

    def test_merge_runs_the_gate_script_with_the_head_sha(self):
        calls = []
        orig = nl.subprocess.run

        class R:
            def __init__(self, out): self.stdout, self.stderr, self.returncode = out, "", 0

        def fake(argv, **kw):
            calls.append(argv)
            return R("a" * 40 + "\n") if argv[0] == "gh" else R("OK #12 R3\nPR #12 MERGED")

        nl.subprocess.run = fake
        try:
            out = nl.do_merge("12", "/tmp")
        finally:
            nl.subprocess.run = orig
        self.assertEqual(calls[1], ["scripts/merge-pr.sh", "12", "--auto", "R3", "--reviewed", "a" * 40])
        self.assertIn("MERGED", out)


class Reply(unittest.TestCase):
    def test_reply_headers_are_latin1_safe(self):
        sent = {}
        orig = nl.urllib.request.urlopen

        class Resp:
            def read(self): return b""

        def fake(req, timeout=0):
            sent["headers"] = dict(req.header_items())
            return Resp()

        nl.urllib.request.urlopen = fake
        try:
            nl.post("http://x.invalid/t", "đã chạy: lệnh")
        finally:
            nl.urllib.request.urlopen = orig
        for v in sent["headers"].values():
            v.encode("latin-1")   # raises if a header holds a non-latin-1 character (http.client would refuse the request)


class Fresh(unittest.TestCase):
    def msg(self, **kw):
        return {"event": "message", "id": "a1", "time": 1000, "message": "status", **kw}

    def test_new_message_is_handled_once(self):
        seen = set()
        self.assertTrue(nl.fresh(self.msg(), seen, 900))
        seen.add("a1")
        self.assertFalse(nl.fresh(self.msg(), seen, 900))

    def test_old_messages_are_never_replayed(self):
        self.assertFalse(nl.fresh(self.msg(time=800), set(), 900))

    def test_keepalive_open_and_empty_events_are_ignored(self):
        for e in ({"event": "keepalive", "id": "k1", "time": 1000}, {"event": "open", "id": "o1", "time": 1000},
                  self.msg(message=""), self.msg(id="")):
            self.assertFalse(nl.fresh(e, set(), 900), e)


if __name__ == "__main__":
    unittest.main()
