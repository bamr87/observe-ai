"""Health checks and the jobs collector, on made-up command output."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from twindash import config  # noqa: E402
from twindash.collectors import jobs  # noqa: E402
from twindash.triage import health  # noqa: E402
from twindash.triage.store import Store  # noqa: E402

T0 = 1_800_000_000.0
HEX = "a" * 64
CTR = {"Id": "c1", "Names": ["shop-web-1"], "State": "running", "Status": "Up", "Restarts": 0, "StartedAt": T0 - 1000}


class HealthCase(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.store = Store(f"{d.name}/t.db")
        self.addCleanup(self.store.db.close)
        self.cfg = config.merge(config.DEFAULTS, {"stack": {"runtime": "podman"}, "host": {"mounts": [], "cpu_temp": {}, "disk_temp": {}}})
        self.sent = []
        self.failed, self.ctrs = "", [dict(CTR)]
        self.swap = 0.0
        for name, value in {"run": self.run_, "journal_tail": lambda *_: "why", "container_errors": lambda *_: "why"}.items():
            p = mock.patch.object(health, name, value)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(health, "read", self.read)
        p.start()
        self.addCleanup(p.stop)
        self.h = self.health()
        self.now = T0

    def health(self):
        h = health.Health(self.cfg, self.store, self.sent.append)
        return h

    def run_(self, args, timeout=20):
        if args[0] == "systemctl":
            return self.failed if "--user" in args else ""
        return json.dumps(self.ctrs)

    def read(self, p):
        p = str(p)
        if p == "/proc/meminfo":
            return f"MemTotal: 100 kB\nMemAvailable: 50 kB\nSwapTotal: 1000 kB\nSwapFree: {round(1000 - 10 * self.swap)} kB"
        return "9999999 1" if p == "/proc/uptime" else ""

    def passes(self, n):
        for _ in range(n):
            self.h.once(self.now)
            self.now += 60
        out, self.sent[:] = [(a["severity"], a["rule"], a["key"]) for a in self.sent], []
        return out


class Findings(HealthCase):
    def test_a_failed_unit_has_to_last_and_is_told_once_and_again_when_over(self):
        self.failed = "shop.service loaded failed failed Shop\n"
        self.assertEqual(self.passes(1), [])
        self.assertEqual(self.passes(5), [("high", "failed-unit", "user:shop.service")])
        self.failed = ""
        self.assertEqual(self.passes(2), [])
        self.assertEqual(self.passes(3), [("info", "failed-unit", "user:shop.service")])

    def test_a_health_check_that_timed_out_is_no_failed_unit(self):
        self.failed = f"{HEX}-1f2e3d.service loaded failed failed [systemd-run] podman healthcheck run\nrun-u12.service x x x\n"
        self.assertEqual(self.passes(5), [])

    def test_a_restart_of_the_daemon_neither_repeats_nor_forgets(self):
        self.failed = "shop.service loaded failed failed Shop\n"
        self.passes(3)
        self.h = self.health()
        self.assertEqual(self.passes(3), [])
        self.assertEqual([o["key"] for o in self.h.open()], ["user:shop.service"])
        self.now += 86400
        self.assertEqual(self.passes(1), [("high", "failed-unit", "user:shop.service")])   # once a day while it lasts

    def test_swap_that_sits_on_the_threshold_does_not_flap(self):
        warn, high = self.cfg["host"]["swap"]
        for v in (warn + 1, warn + 1, warn - 1, warn + 1, warn - 2, warn - 1, warn - 1):
            self.swap = v
            self.h.once(self.now)
        self.assertEqual([a["severity"] for a in self.sent], ["warn"])
        self.swap = high + 1
        self.assertEqual(self.passes(2)[-1][0], "high")

    def test_restarts_are_counted_and_boot_is_forgiven(self):
        self.passes(1)
        self.ctrs[0]["Restarts"] = 1
        self.assertEqual(self.passes(1), [("warn", "container-restarts", "shop-web-1")])
        self.ctrs[0]["Restarts"] = 3
        self.assertEqual(self.passes(1), [("high", "container-restarts", "shop-web-1")])
        other = {**CTR, "Id": "c2", "Names": ["db"]}
        self.ctrs.append(other)
        self.passes(1)
        other.update(Restarts=30, StartedAt=self.now - 9999999 + 20)   # its latest start: 20 s after boot
        self.assertEqual(self.passes(1), [])

    def test_a_crash_is_told_once_and_a_stop_not_at_all(self):
        self.passes(1)
        for code, want in ((143, []), (3, [("high", "container-exit", "shop-web-1@5")])):
            self.ctrs[0].update(State="running")
            self.passes(1)
            self.ctrs[0].update(State="exited", ExitCode=code, ExitedAt=5)
            with mock.patch.object(health, "run", lambda a, timeout=20: "no false" if "inspect" in a else self.run_(a)):
                self.assertEqual(self.passes(3), want)

    def test_one_broken_check_does_not_stop_the_others_or_end_its_findings(self):
        self.failed = "shop.service loaded failed failed Shop\n"
        self.passes(3)
        broken = mock.Mock(side_effect=RuntimeError("no systemd"))
        self.swap = 99
        with mock.patch.object(health.Checks, "units", broken), mock.patch.object(health, "log_error"):
            self.assertEqual(self.passes(5), [("high", "swap-full", "swap")])
            self.assertIn("no systemd", self.h.state["errors"]["units"])
        self.assertEqual({o["rule"] for o in self.h.open()}, {"failed-unit", "swap-full"})


SHOW = """Id=shop.service
Description=Shop
LoadState=loaded
ActiveState={state}
SubState=running
Result=success
UnitFileState=enabled
FragmentPath={home}/.config/systemd/user/shop.service
Type=simple
Restart=always
NRestarts=2
MemoryCurrent=1000
CPUUsageNSec={cpu}
ExecMainStatus=0
ActiveEnterTimestamp=@1798563232
TriggeredBy=shop.timer other.path

Id=distro.service
LoadState=loaded
ActiveState=active
MemoryCurrent=[not set]
FragmentPath=/usr/lib/systemd/user/distro.service

Id=distro-broken.service
LoadState=loaded
ActiveState=failed
MemoryCurrent=18446744073709551615
FragmentPath=/usr/lib/systemd/user/distro-broken.service
"""


class Jobs(unittest.TestCase):
    def setUp(self):
        self.state, self.cpu, self.asked = "active", 0, []
        p = mock.patch.object(jobs, "ask", self.ask)
        p.start()
        self.addCleanup(p.stop)
        self.j = jobs.Jobs(config.merge(config.DEFAULTS, {"jobs": {"scopes": ["user"]}}))

    def ask(self, scope, *args):
        self.asked.append(args)
        if args[0] == "list-units":
            return f"shop.service x\n{HEX}-1.service x\ndistro.service x\n" if "--all" in args else "distro-broken.service x\n"
        if args[0] == "list-unit-files":
            return "shop.service enabled\ntemplate@.service static\nold.service masked\n"
        if args[0] == "list-timers":
            return json.dumps([{"unit": "shop.timer", "next": 1.8e15, "last": 0, "activates": "shop.service"}])
        return SHOW.format(state=self.state, home=os.path.expanduser("~"), cpu=self.cpu)

    def test_ours_and_whatever_failed(self):
        rows = {r["id"]: r for r in self.j.sample()}
        self.assertEqual(list(rows), ["user:distro-broken.service", "user:shop.service"])   # trouble first
        shop = rows["user:shop.service"]
        self.assertEqual((shop["since"], shop["restarts"], shop["mem"], shop["timer"], shop["level"]),
                         (1798563232.0, 2, 1000, "shop.timer", 0))
        self.assertIsNone(rows["user:distro-broken.service"]["mem"])
        self.assertEqual(rows["user:distro-broken.service"]["level"], 2)
        self.assertNotIn(f"{HEX}-1.service", str(self.asked))

    def test_cpu_is_a_rate(self):
        self.j.sample()
        self.cpu = 5 * 10**8
        with mock.patch.object(jobs.Counter, "rate", return_value=0.5):
            self.assertEqual(self.j.sample()[-1]["cpu"], 50.0)

    def test_the_full_listing_is_rare(self):
        self.j.sample()
        self.asked.clear()
        self.j.sample()
        self.assertNotIn("list-unit-files", [a[0] for a in self.asked])

    def test_meant_to_run_and_does_not(self):
        self.state = "inactive"
        self.assertEqual({r["name"]: r["level"] for r in self.j.sample()}["shop.service"], 1)

    def test_systemd_that_does_not_answer_is_said(self):
        with mock.patch.object(jobs, "ask", side_effect=RuntimeError("no bus")):
            self.assertEqual(self.j.sample(), [])
        self.assertIn("no bus", self.j.error)


if __name__ == "__main__":
    unittest.main()
