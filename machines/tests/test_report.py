"""The reporter: what it says, what it lets itself be asked, and that it never does more than the machine's file allows.
The exporter, triage and observe-ai are small servers on loopback; nothing is started or stopped."""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from twindash import config, report  # noqa: E402
from twindash.collectors.containers import Ctr  # noqa: E402
from twindash.triage.store import Store  # noqa: E402

FEEDS = {
    "resources": {"cpus": 8, "load": [1, 1, 1], "uptime": 5.0, "temps": {"Tctl": 50.0},
                  "rows": [{"kind": "swap", "name": "Swap", "pct": 95.0, "used": 95, "total": 100, "level": 2}]},
    "checks": {"rows": [{"check": "cpu", "level": 0, "text": "calm"}]},
    "jobs": {"rows": [{"id": "user:shop.service", "kind": "service", "name": "shop.service", "state": "active", "level": 0},
                      {"id": "system:sshd.service", "kind": "service", "name": "sshd.service", "state": "active", "level": 0},
                      {"id": f"user:{report.UNIT}", "kind": "service", "name": report.UNIT, "state": "active", "level": 0}]},
    "containers": {"rows": [{"name": "shop-db-1", "image": "postgres", "state": "running", "status": "Up", "project": "shop",
                             "level": 0, "mem": 5, "cpu": 0.1}]},
}


class Server(http.server.ThreadingHTTPServer):
    """One of the three. `answer(method, path, query, body)` → (status, object)."""

    def __init__(self, answer):
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def reply(self):
                u = urllib.parse.urlparse(self.path)
                n = int(self.headers.get("content-length") or 0)
                outer.auth = self.headers.get("authorization")
                st, out = answer(self.command, u.path, dict(urllib.parse.parse_qsl(u.query)),
                                 json.loads(self.rfile.read(n)) if n else None)
                data = json.dumps(out).encode()
                self.send_response(st)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            do_GET = do_POST = reply

            def log_message(self, *_):
                pass
        super().__init__(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.serve_forever, args=(0.01,), daemon=True).start()


class ReportCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.store = Store(f"{self.dir.name}/triage.db")
        self.addCleanup(self.store.db.close)
        self.got, self.asked, self.requests, self.after = [], [], [], 0
        self.exporter, self.triage, self.observe = (Server(f) for f in (self.feeds, self.triage_api, self.observe_api))
        for s in (self.exporter, self.triage, self.observe):
            self.addCleanup(s.server_close)
            self.addCleanup(s.shutdown)
        token = Path(self.dir.name) / "token"
        token.write_text("secret\n")
        self.cfg = config.merge(config.DEFAULTS, {
            "machine": {"name": "box"}, "exporter": {"port": self.exporter.server_port},
            "triage": {"port": self.triage.server_port},
            "observe": {"url": f"http://127.0.0.1:{self.observe.server_port}/", "token_file": str(token)}})
        self.ran = []
        run = mock.patch.object(report.subprocess, "run", side_effect=self.run_)
        run.start()
        self.addCleanup(run.stop)
        out = mock.patch("builtins.print")
        out.start()
        self.addCleanup(out.stop)

    def run_(self, cmd, **_):
        self.ran.append(cmd)
        bad = cmd[-1] == "broken.service"
        return subprocess.CompletedProcess(cmd, 1 if bad else 0, "", "Unit broken.service not found." if bad else "")

    def feeds(self, _method, path, _q, _body):
        feed = FEEDS.get(path.rsplit("/", 1)[1])
        return (200, feed) if feed else (404, {})

    def triage_api(self, method, path, q, _body):
        if method == "POST":
            self.asked.append((path, q))
            if path == "/api/ack":
                self.store.ack(int(q["id"]))
            return 200, {"ok": True, "message": "fine"}
        if path == "/api/unacked":
            return 200, self.store.unacked()
        return 200, self.store.alerts(after=int(q.get("after", 0)), since=float(q.get("since", 0)), limit=int(q["limit"]),
                                      oldest=q.get("oldest") == "1")

    def observe_api(self, _method, _path, _q, body):
        self.got.append(body)
        self.after = max([self.after, *(a["id"] for a in body.get("alerts") or [])])
        requests, self.requests = self.requests, []
        return 200, {"ok": True, "alerts_after": self.after, "requests": requests}

    def reporter(self, **allow):
        self.cfg["observe"]["allow"] = {**config.DEFAULTS["observe"]["allow"], **allow}
        return report.Reporter(self.cfg)

    def alert(self, title="x", ts=None, severity="high"):
        import time
        return self.store.add_alert({"ts": ts or time.time(), "severity": severity, "title": title, "detail": {}})


class Says(ReportCase):
    def test_a_container_somebody_stopped_is_no_trouble_and_a_crash_is(self):
        def level(code, state="exited", status=""):
            c = Ctr({"Id": "x", "State": state, "ExitCode": code, "Status": status})
            row = {"name": "c", "state": state, "status": status, "exit": c.exit_code, "level": c.health()}
            with mock.patch.dict(FEEDS, containers={"rows": [row]}):
                return next(j["level"] for j in self.reporter().body()["jobs"] if j["id"] == "container:c")
        self.assertEqual([level(c) for c in (0, 130, 137, 143, 1, 139)], [0, 0, 0, 0, 2, 2])
        self.assertEqual(level(0, "running", "Up 2 hours (unhealthy)"), 2)
        self.assertEqual(level(0, "running", "Up 2 seconds (starting)"), 1)

    def test_the_whole_machine_in_one_request(self):
        r = self.reporter(restart=["container:shop-*"])
        r.once()
        [body] = self.got
        self.assertEqual(self.observe.auth, "Bearer secret")
        self.assertEqual((body["machine"], body["version"], body["errors"]), ("box", 1, []))
        self.assertEqual({j["id"]: j["can"] for j in body["jobs"]},
                         {"user:shop.service": [], "system:sshd.service": [], f"user:{report.UNIT}": [],
                          "container:shop-db-1": ["restart"]})
        self.assertEqual(body["resources"][0]["pct"], 95.0)
        self.assertNotIn("alerts", body)   # it does not know yet which ones the server has

    def test_alerts_go_once_the_server_has_said_where_to_start(self):
        for n in range(3):
            self.alert(f"a{n}")
        self.alert("a digest", severity="digest")
        r = self.reporter()
        r.once()
        r.once()
        self.assertEqual([a["title"] for a in self.got[1]["alerts"]], ["a0", "a1", "a2"])
        self.assertEqual((self.got[1]["unacked"], self.got[1]["newest_alert"]), ([1, 2, 3], 4))

    def test_a_long_backlog_goes_in_order_and_whole(self):
        import time
        self.alert("too old", ts=time.time() - 8 * 86400)
        for n in range(450):
            self.alert(f"a{n}", ts=time.time() - 7200)
        r = self.reporter()
        for _ in range(5):
            r.once()
        titles = [a["title"] for b in self.got for a in b.get("alerts") or []]
        self.assertEqual(titles, [f"a{n}" for n in range(450)])

    def test_a_verdict_that_comes_later_is_sent_too(self):
        aid = self.alert()
        r = self.reporter()
        r.once()
        r.once()
        self.store.update_alert(aid, {"verdict": {"verdict": "noise"}, "private": "not listed"})
        r.once()
        self.assertEqual(self.got[2]["alerts"][0]["detail"], {"verdict": {"verdict": "noise"}})

    def test_an_exporter_that_is_down_is_said(self):
        self.cfg["exporter"]["port"] = 1
        r = self.reporter()
        r.once()
        self.assertEqual(self.got[0]["jobs"], [])
        self.assertIn("exporter does not answer", self.got[0]["errors"][0])


class Does(ReportCase):
    def ask(self, r, verb, target="", **args):
        self.requests = [{"id": 7, "verb": verb, "target": target, "args": args, "by": "amy"}]
        r.once()
        [result] = r.results
        r.once()
        self.assertEqual(self.got[-1]["results"], [result])   # told in the next report, and only once
        self.assertEqual(r.results, [])
        return result["ok"], result["message"]

    def test_nothing_unless_the_file_allows_it(self):
        r = self.reporter()
        for verb, target in (("restart", "user:shop.service"), ("ack", ""), ("mute", "abc123"), ("rm", "user:shop.service")):
            ok, text = self.ask(r, verb, target)
            self.assertFalse(ok)
            self.assertIn("refused", text)
        self.assertEqual((self.ran, self.asked), ([], []))

    def test_what_is_listed_and_nothing_beside_it(self):
        r = self.reporter(restart=["user:shop.service"], stop=["container:shop-*"])
        self.assertEqual(self.ask(r, "restart", "user:shop.service"), (True, "restart shop.service"))
        self.assertTrue(self.ask(r, "stop", "container:shop-db-1")[0])
        self.assertEqual(self.ran, [["systemctl", "--user", "restart", "--", "shop.service"], ["podman", "stop", "shop-db-1"]])
        self.assertFalse(self.ask(r, "stop", "user:shop.service")[0])
        self.assertFalse(self.ask(r, "restart", "container:shop-db-1")[0])
        self.assertEqual(len(self.ran), 2)

    def test_a_star_reaches_no_system_unit_no_invented_one_and_not_itself(self):
        r = self.reporter(restart=["*"], start=["*"], stop=["*"])
        for target in ("system:sshd.service", f"user:{report.UNIT}", "user:invented.service", "user:--force", "container:x; id",
                       "", "shop.service"):
            self.assertFalse(self.ask(r, "restart", target)[0], target)
        self.assertEqual(self.ran, [])

    def test_a_failure_is_told_with_its_reason(self):
        with mock.patch.dict(FEEDS, jobs={"rows": [{"id": "user:broken.service", "kind": "service", "name": "broken.service"}]}):
            ok, text = self.ask(self.reporter(start=["user:*"]), "start", "user:broken.service")
        self.assertEqual((ok, text), (False, "exit 1: Unit broken.service not found."))

    def test_alerts_when_allowed(self):
        a, b = self.alert(), self.alert()
        r = self.reporter(alerts=True)
        self.assertEqual(self.ask(r, "ack", ids=[a, b]), (True, "2 of 2 acknowledged"))
        self.assertEqual(self.store.unacked()["ids"], [])
        self.assertTrue(self.ask(r, "mute", "abc123", days=3, reason="known")[0])
        self.assertEqual(self.asked[-1], ("/api/mute", {"fp": "abc123", "days": "3.0", "reason": "known"}))
        self.assertTrue(self.ask(r, "unmute", "abc123")[0])
        self.assertEqual(self.asked[-1][1]["days"], "0")
        self.assertFalse(self.ask(r, "judge", "../../x")[0])


if __name__ == "__main__":
    unittest.main()
