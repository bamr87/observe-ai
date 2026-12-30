"""Triage: one fault is one alert, old news interrupts nobody, addresses are named, nothing is lost while the log store
is down. No journal, no model, no network beyond a server on loopback."""
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from twindash import config, util  # noqa: E402
from twindash.triage import settings  # noqa: E402
from twindash.triage.addresses import describe, in_texts  # noqa: E402
from twindash.triage.daemon import Triage  # noqa: E402
from twindash.triage.patterns import parse  # noqa: E402
from twindash.triage.rules import Engine, compile_rules  # noqa: E402
from twindash.triage.ship import Shipper  # noqa: E402

PAGE_ALLOCATION = """\
python3: page allocation failure: order:0, mode:0x140dca(GFP_HIGHUSER_MOVABLE|__GFP_ZERO|__GFP_COMP), nodemask=(null)
CPU: 11 UID: 1000 PID: 41234 Comm: python3 Not tainted 6.1.0-example #1 PREEMPT(full)
Hardware name: Example Board, BIOS 1001 01/02/2026
Call Trace:
 <TASK>
 dump_stack_lvl+0x5d/0x80
 warn_alloc+0x163/0x190
 do_try_to_free_pages+0xd9/0x4c0
 exc_page_fault+0x7e/0x1a0
RIP: 0033:0x7f0a1c2d3e4f
Code: 48 8b 44 24 08 c5 fe 6f 06 48 83 ee 80 c5 fd 7f 07
RAX: 00007f0a00000000 RBX: 0000000000001000 RCX: 00007f0a11111111
Mem-Info:
Node 0 DMA32: 12*4kB (UM) 9*8kB (UME) 4*16kB (UME)""".splitlines()

GPU_FAULT = """\
amdgpu 0000:03:00.0: [gfxhub] page fault (src_id:0 ring:24 vmid:9 pasid:32770)
amdgpu 0000:03:00.0:  Process model-server pid 4242 thread model-server pid 4242
amdgpu 0000:03:00.0:   in page starting at address 0x00007f1122334000 from client 10
amdgpu 0000:03:00.0: GCVM_L2_PROTECTION_FAULT_STATUS:0x00901A31
amdgpu 0000:03:00.0: \t MORE_FAULTS: 0x1
amdgpu 0000:03:00.0: \t PERMISSION_FAULTS: 0x3
amdgpu 0000:03:00.0: [gfxhub] page fault (src_id:0 ring:24 vmid:9 pasid:32770)
amdgpu 0000:03:00.0: [gfxhub] page fault (src_id:0 ring:24 vmid:9 pasid:32770)""".splitlines()


class Model:
    """Judges everything the same way and keeps what it was asked."""

    def __init__(self, verdict="degraded"):
        self.verdict, self.asked, self.calls = verdict, [], []
        self.state, self.started_unit = "ready", False

    def judge(self, prompt, span=None):
        self.asked.append(prompt)
        return {"verdict": self.verdict, "confidence": 0.9, "category": "hardware", "title": "Something broke",
                "explanation": "", "action": "", "model": "fake", "seconds": 0.0, "tokens": [1, 1]}


class TriageCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        cfg = config.merge(config.DEFAULTS, {
            "machine": {"name": "box"},
            "triage": {"db": f"{self.dir.name}/triage.db", "events": f"{self.dir.name}/events.jsonl", **self.triage()}})
        self.tr = Triage(cfg)
        self.addCleanup(self.tr.store.db.close)
        self.tr.first_run = False
        self.tr.llm = Model()
        self.tr.notifier.desktop = mock.Mock()

    def triage(self):
        return {}

    def log(self, message, at=None, ident="kernel", prio=4, **fields):
        self.tr.ingest(parse({"MESSAGE": message, "SYSLOG_IDENTIFIER": ident, "PRIORITY": str(prio), "__CURSOR": "c",
                              "__REALTIME_TIMESTAMP": str(int((at or time.time()) * 1e6)), **fields}))

    def judge_all(self):
        while (item := self.tr.next_item())[0]:
            self.tr.judge(*item)

    def alerts(self):
        return self.tr.store.alerts()


class Reports(TriageCase):
    def test_a_kernel_report_is_judged_once(self):
        for line in PAGE_ALLOCATION:
            self.log(line)
        self.judge_all()
        self.assertEqual(len(self.alerts()), 1)
        self.assertEqual(len(self.tr.llm.asked), 1)
        prompt = self.tr.llm.asked[0]
        self.assertIn("page allocation failure", prompt)
        self.assertIn("It opens a kernel report", prompt)
        self.assertIn("warn_alloc+0x163/0x190", prompt)
        self.assertNotIn("Logged within 2 minutes", prompt)   # its own lines are not its surroundings
        self.assertEqual(self.tr.count_at("", int(time.time() // 60)), len(PAGE_ALLOCATION))   # all of them are counted

    def test_a_gpu_fault_is_one_alert_with_its_verdict(self):
        for line in GPU_FAULT:
            self.log(line)
        self.judge_all()
        [alert] = self.alerts()
        self.assertEqual((alert["rule"], alert["severity"]), ("gpu-fault", "high"))
        self.assertEqual(alert["detail"]["verdict"]["verdict"], "degraded")

    def test_a_second_fault_a_minute_later_counts_again(self):
        now = time.time()
        for minutes in (3, 2, 1):
            for line in GPU_FAULT:
                self.log(line, at=now - minutes * 60)
        self.assertEqual([a["severity"] for a in self.alerts()], ["high", "critical"])

    def test_the_line_after_cut_here_is_the_header(self):
        self.log("------------[ cut here ]------------")
        self.log("refcount leaked on struct example")
        self.log("RAX: 0000000000000000 RBX: ffff888100000000 RCX: 0000000000000000")
        self.log("---[ end trace 0000000000000000 ]---")
        self.log("usb 1-2: device descriptor read/64, error -71")   # nothing to do with it
        self.judge_all()
        self.assertEqual(len(self.tr.llm.asked), 2)
        self.assertIn("refcount leaked", self.tr.llm.asked[0])
        self.assertIn("device descriptor", self.tr.llm.asked[1])

    def test_a_rule_still_sees_every_line_of_a_report(self):
        self.log(PAGE_ALLOCATION[0])
        self.log("Out of memory: Killed process 77 (python3) total-vm:1kB")
        self.assertEqual([a["rule"] for a in self.alerts()], ["oom-kill"])

    def test_a_later_line_stands_on_its_own(self):
        now = time.time()
        self.log(PAGE_ALLOCATION[0], at=now - 60)
        self.log("RIP: 0033:0x7f0a1c2d3e4f", at=now - 60)
        self.log("RIP: 0033:0x7f0a1c2d3e4f", at=now)
        rip = next(p for p in self.tr.pats.values() if p["template"].startswith("RIP"))
        self.assertIsNone(rip["part_of"])

    def test_lines_of_a_report_stay_unjudged_after_a_restart(self):
        for line in PAGE_ALLOCATION:
            self.log(line)
        self.judge_all()
        self.tr.flush()
        self.tr.pats = self.tr.store.patterns()
        self.assertEqual(self.tr.next_item(), (None, None))


class Late(TriageCase):
    def test_a_stale_warning_is_stored_and_not_sent(self):
        self.log("example service lost its mind", at=time.time() - 5 * 3600, ident="example")
        self.judge_all()
        self.assertEqual(self.alerts(), [])
        [p] = self.tr.pats.values()
        self.assertEqual(p["verdict"], "degraded")
        self.assertEqual(self.tr.status()["late_verdicts"], 1)

    def test_a_stale_serious_verdict_goes_to_the_digest_with_its_age(self):
        self.tr.llm = Model("critical")
        self.log("example service lost its mind", at=time.time() - 5 * 3600, ident="example")
        self.judge_all()
        [alert] = self.alerts()
        self.assertEqual(alert["severity"], "warn")
        self.assertIn("last logged 5.0 h ago", alert["title"])

    def test_a_fresh_one_is_sent_as_it_is(self):
        self.tr.llm = Model("critical")
        self.log("example service lost its mind", ident="example")
        self.judge_all()
        self.assertEqual([a["severity"] for a in self.alerts()], ["critical"])


class OneOff(TriageCase):
    def test_the_output_of_an_unnamed_container_is_not_judged(self):
        self.log("error: the example failed", ident="conmon", CONTAINER_NAME="quirky_turing")
        self.log("error: the example failed", ident="conmon", CONTAINER_NAME="shop-web-1")
        self.judge_all()
        self.assertEqual(len(self.tr.llm.asked), 1)
        self.assertIn("shop-web-", self.tr.llm.asked[0])


class Addresses(TriageCase):
    def test_each_kind(self):
        nets = settings({})["networks"]
        for ip, want in {"10.89.13.8": "a container on this machine", "127.0.0.1": "this machine itself",
                         "::1": "this machine itself", "192.168.1.9": "a private", "8.8.8.8": "a public internet",
                         "fe80::1": "link-local", "2606:4700:4700::1111": "a public internet"}.items():
            self.assertTrue(describe(ip, nets).startswith(want), (ip, describe(ip, nets)))
        self.assertEqual(describe("999.1.1.1", nets), "")

    def test_the_narrowest_network_names_it(self):
        self.assertEqual(describe("10.89.1.1", {"10.0.0.0/8": "wide", "10.89.0.0/16": "narrow", "bad": "x"}), "narrow")

    def test_times_versions_and_mac_addresses_are_not_addresses(self):
        self.assertEqual(in_texts(["at 12:30:45 v1.2.3.4.5 from 00:1a:2b:3c:4d:5e"], {}), [])

    def test_the_model_is_told(self):
        self.log("warning: connection from 10.89.13.8 refused", ident="example")
        self.judge_all()
        self.assertIn("Addresses in it: 10.89.13.8 is a container on this machine", self.tr.llm.asked[0])


class Rules(unittest.TestCase):
    def hits(self, msg, ident="example"):
        engine = Engine(compile_rules({}), 3600, lambda *_: True)
        return [h["rule"] for h in engine.check({"ident": ident, "comm": ident, "msg": msg, "ts": time.time()})]

    def test_a_full_disk_however_it_is_written(self):
        for msg in ("cp: error writing '/srv/x': No space left on device", "No space left on device",
                    "write /var/lib/x/layer.tar: no space left on device",
                    "OSError: [Errno 28] No space left on device: '/srv/x'",
                    "Error: No space left on device (os error 28)", '{"error":"write /x: no space left on device"}',
                    "ENOSPC: no space left on device, write"):
            self.assertEqual(self.hits(msg), ["disk-full"], msg)

    def test_a_text_about_a_full_disk_is_not_one(self):
        for msg in ('"ask": "A filesystem reports `No space left on device`, but df shows room. Why?"',
                    "what does 'No space left on device' mean", "docs: No space left on device means inodes ran out"):
            self.assertEqual(self.hits(msg), [], msg)


class Intake(http.server.BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        ok = self.server.up
        if ok:
            self.server.got += body
            self.server.auth.add(self.headers.get("authorization"))
        self.send_response(200 if ok else 503)
        self.end_headers()

    def log_message(self, *_):
        pass


class Ship(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Intake)
        self.srv.got, self.srv.up, self.srv.auth = [], False, set()
        threading.Thread(target=self.srv.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)

    def shipper(self, **over):
        elk = {**settings({})["elk"], "url": f"http://127.0.0.1:{self.srv.server_port}", "buffer": 10, "batch": 4,
               "spool": f"{self.dir.name}/spool", **over}
        return Shipper(elk, "box")

    def numbers(self):
        return [d["n"] for d in self.srv.got]

    def test_an_outage_loses_nothing(self):
        s = self.shipper()
        for n in range(57):
            s.put({"n": n})
        self.assertFalse(s.send())
        self.assertGreater(s.spooled(), 0)
        self.srv.up = True
        self.assertTrue(s.send())
        self.assertEqual(self.numbers(), list(range(57)))
        self.assertEqual((s.dropped, s.sent, s.spooled(), s.error), (0, 57, 0, ""))

    def test_a_restart_loses_nothing(self):
        s = self.shipper()
        for n in range(7):
            s.put({"n": n})
        s.save()
        self.srv.up = True
        again = self.shipper()
        again.put({"n": 7})
        self.assertTrue(again.send())
        self.assertEqual(self.numbers(), list(range(8)))

    def test_the_spool_has_a_limit_and_counts_what_it_drops(self):
        s = self.shipper(spool_mb=1)
        for n in range(60):
            s.put({"n": n, "text": "x" * 60_000})
        self.assertLessEqual(s.spooled(), 2**20)
        self.srv.up = True
        s.send()
        self.assertEqual(self.numbers(), list(range(s.dropped, 60)))
        self.assertGreater(s.dropped, 0)

    def test_the_files_are_private(self):
        s = self.shipper()
        for n in range(20):
            s.put({"n": n})
        self.assertEqual({oct(p.stat().st_mode & 0o777) for p in s.files()}, {"0o600"})

    def test_it_signs_in(self):
        secret = Path(self.dir.name) / "password"
        secret.write_text("s3cret\n")
        self.srv.up = True
        s = self.shipper(user="observe", password_file=str(secret))
        s.put({"n": 1})
        self.assertTrue(s.send())
        self.assertEqual(self.srv.auth, {"Basic b2JzZXJ2ZTpzM2NyZXQ="})
        secret.unlink()
        s.put({"n": 2})
        self.assertFalse(s.send())
        self.assertIn("cannot read", s.error)


class ErrorLog(unittest.TestCase):
    def test_a_repeated_error_is_written_once_an_hour(self):
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "errors.log"
            with mock.patch.object(util.Guard, "LOG", log), mock.patch.dict(util.LOGGED, clear=True):
                def fail():
                    try:
                        raise RuntimeError("HTTP 503")
                    except RuntimeError:
                        util.log_error("tui panel")
                for _ in range(500):
                    fail()
                self.assertEqual(log.read_text().count("tui panel"), 1)
                util.LOGGED[("tui panel", "RuntimeError: HTTP 503")][0] -= 3601
                fail()
                self.assertIn("(499 more since", log.read_text())


if __name__ == "__main__":
    unittest.main()
