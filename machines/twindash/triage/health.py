"""Health checks for what no single log line announces: a unit that stays failed, a container that keeps restarting,
memory and swap running out, a disk filling up, a sensor near its limit, an SSD written faster than it is rated for.

A finding has to hold for a few checks before it alerts. It alerts again only when it gets worse, or once a day while
it lasts, and says so when it clears. Alerts take the same way as the journal's: the database, events.jsonl, the
desktop, the digest.

Off by default. On: [triage.health] enabled = true. Swap, mounts, sensors and endurance come from [host] and [storage]
of the machine file; the thresholds below can be overridden under [triage.health]."""
from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path

from ..collectors.jobs import PASSING
from ..config import merge
from ..util import log_error, read
from . import rank

DEFAULTS: dict = {
    "enabled": False,
    "interval": 60,
    "resolve_after": 3,        # checks in a row without the finding before it counts as over
    "remind": 86400,           # a finding still open after this long alerts again
    "units": {
        "exclude": "",         # failed units to leave out, besides the ones made up for a single run
        "expect": [],          # user services that should always be active
    },
    "containers": {
        "ignore": "",          # names that come and go, e.g. "(test|^ci-)"
        "restart_window": 21600,            # restarts by the restart policy, counted over this many seconds …
        "restart_levels": [[1, "warn"], [2, "high"], [10, "critical"]],   # … reach these
        # A container whose latest start came this soon after boot is not counted: there, podman restarts with no
        # pause until network and DNS are up. One that keeps failing past this is counted as usual.
        "boot_grace": 180,
    },
    "memory": {"available": [10, 5], "pressure": [5, 15]},   # % available (warn, high) · PSI full avg60 (warn, high)
    "temps": {"margin_warn": 10, "margin_high": 5},          # sensors with a limit of their own: this far below it
    "writes": {"high_pace": 4, "warn_pace": 2},              # × the daily endurance budget, over 6 h / 24 h
}
FRIENDLY = {"k10temp": "CPU", "coretemp": "CPU", "nvme": "NVMe SSD", "amdgpu": "GPU", "spd5118": "RAM"}
# which check raises which rules: only a check that ran can say that its findings are over
RULES = {"units": ("failed-unit", "service-down"), "containers": ("container-restarts", "container-unhealthy"),
         "memory": ("low-memory", "memory-pressure", "swap-full"), "disks": ("disk-space",),
         "temps": ("temperature",), "writes": ("ssd-writes",)}


def settings(cfg: dict) -> dict:
    host, storage = cfg["host"], cfg["storage"]
    own = {"swap": host["swap"], "mounts": host["mounts"], "cpu_temp": host.get("cpu_temp"),
           "disk_temp": host.get("disk_temp"), "endurance": storage.get("endurance") or {},
           "runtime": cfg["containers"]["runtime"] or cfg["stack"]["runtime"] if cfg["containers"]["enabled"] else ""}
    return merge(merge(DEFAULTS, own), (cfg.get("triage") or {}).get("health") or {})


def span(s: float) -> str:
    return f"{s / 60:.0f} min" if s < 5400 else f"{s / 3600:.1f} h" if s < 172800 else f"{s / 86400:.1f} d"


def gib(b: float) -> str:
    return f"{b / 2**30:.1f} GiB"


def run(args: list[str], timeout: float = 20) -> str:
    r = subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False)
    if r.returncode != 0 and not r.stdout:
        raise RuntimeError(f"{' '.join(args[:3])}: exit {r.returncode}: {r.stderr.strip()[:200]}")
    return r.stdout


def grade(v: float, warn: float, high: float, held: bool, margin: float, lower_is_worse: bool = False) -> str | None:
    """warn or high. An open finding holds at warn until v is `margin` better than warn, so a value that sits on a
    threshold doesn't alert and clear every few minutes."""
    if lower_is_worse:
        v, warn, high = -v, -warn, -high
    if v >= high:
        return "high"
    return "warn" if v >= warn or (held and v >= warn - margin) else None


def finding(rule: str, key: str, severity: str, title: str, *, body="", sustain: int = 1, category: str = "resource",
            **detail) -> dict:
    return {"rule": rule, "key": key, "severity": severity, "title": title, "body": body, "sustain": sustain,
            "category": category, "detail": detail}


class Checks:
    """One pass: each method returns what is wrong right now."""

    def __init__(self, cfg: dict, state: dict, now: float) -> None:
        self.cfg, self.state, self.now = cfg, state, now
        self.names: dict[str, str] = {}   # container id → name, to say which container a process is in
        self.events: list[dict] = []      # things that happened once (a container crashed), told once by key

    def held(self, rule: str, key: str) -> bool:
        return bool(self.state.get("checks", {}).get(f"{rule}|{key}", {}).get("sev"))

    def top(self, field: str, n: int = 3) -> str:
        rows = []
        for p in Path("/proc").iterdir():
            if not p.name.isdigit():
                continue
            st = read(p / "status")
            m = re.search(rf"^{field}:\s+(\d+) kB", st, re.M)
            if m and m.group(1) != "0":
                name = re.search(r"^Name:\s+(.*)$", st, re.M)
                rows.append((int(m.group(1)) * 1024, p.name, name.group(1) if name else "?"))
        rows.sort(reverse=True)
        out = []
        for size, pid, name in rows[:n]:
            c = re.search(r"libpod-(?:payload-)?([0-9a-f]{64})", read(f"/proc/{pid}/cgroup"))
            where = f" ({self.names.get(c.group(1), 'a container')})" if c else ""
            out.append(f"{name}{where} {gib(size)}")
        return ", ".join(out)

    def units(self) -> list[dict]:
        u = self.cfg["units"]
        ex, expect, out = re.compile(u["exclude"] or r"(?!)"), list(u["expect"]), []
        for scope in ("system", "user"):
            flag = ["--user"] if scope == "user" else []
            for line in run(["systemctl", *flag, "list-units", "--failed", "--plain", "--no-legend", "--full"]).splitlines():
                name = line.split()[0] if line.split() else ""
                if not name or PASSING.match(name) or ex.search(name) or (scope == "user" and name in expect):
                    continue
                out.append(finding("failed-unit", f"{scope}:{name}", "high", f"{'user ' if flag else ''}unit {name} failed",
                                   category="service", sustain=2, body=lambda n=name, f=flag: journal_tail(n, f)))
        if expect:
            states = run(["systemctl", "--user", "is-active", *expect]).split()
            for name, st in zip(expect, states):
                if st != "active":
                    out.append(finding("service-down", name, "high", f"user service {name} is {st}", category="service",
                                       sustain=3, body=lambda n=name: journal_tail(n, ["--user"])))
        return out

    def containers(self) -> list[dict]:
        c, rt = self.cfg["containers"], self.cfg["runtime"]
        if rt != "podman":   # docker's ps tells neither restarts nor exit times; its health is on the containers board
            return []
        ign, window = re.compile(c["ignore"] or r"(?!)"), float(c["restart_window"])
        levels = sorted((int(n), s) for n, s in c["restart_levels"])
        booted = self.now - float((read("/proc/uptime").split() or ["0"])[0])
        data = json.loads(run([rt, "ps", "-a", "--format", "json"]) or "[]")
        self.names = {x["Id"]: x["Names"][0] for x in data}
        prev, cur, out = self.state.get("containers", {}), {}, []
        for x in data:
            name = x["Names"][0]
            if ign.search(name) or x.get("AutoRemove") or x.get("IsInfra"):
                continue
            p = prev.get(name) if prev.get(name, {}).get("id") == x["Id"] else None   # recreated: a new baseline
            rec = {"id": x["Id"], "restarts": int(x.get("Restarts") or 0), "state": x["State"],
                   "times": list(p["times"]) if p else []}
            started = float(x.get("StartedAt") or 0)
            settled = 0 < started and started - booted <= float(c["boot_grace"])
            if p and rec["restarts"] > p["restarts"] and not settled:
                rec["times"] += [self.now] * min(rec["restarts"] - p["restarts"], 50)
            rec["times"] = [t for t in rec["times"] if t >= self.now - window]
            n = len(rec["times"])
            if sev := next((s for k, s in reversed(levels) if n >= k), None):
                out.append(finding("container-restarts", name, sev, f"container {name} restarted {n}× in the last "
                                   f"{window / 3600:.0f} h ({rec['restarts']} since it was created)", category="service",
                                   body=lambda n=name: container_errors(rt, n)))
            if "(unhealthy)" in x.get("Status", ""):
                out.append(finding("container-unhealthy", name, "high", f"container {name} is unhealthy",
                                   category="service", sustain=2, body=lambda n=name: container_errors(rt, n)))
            if p and p["state"] == "running" and x["State"] == "exited":
                code = x.get("ExitCode")
                pol, oom = (run([rt, "inspect", name, "--format", "{{.HostConfig.RestartPolicy.Name}} {{.State.OOMKilled}}"]).split()
                            + ["", ""])[:2]
                # stopped on purpose: 0, SIGINT 130, SIGTERM 143, SIGKILL 137 after a stop timeout (OOM sets OOMKilled);
                # with a restart policy the runtime brings it back, and container-restarts counts it
                if oom == "true" or (code not in (0, 130, 137, 143) and pol in ("", "no")):
                    self.events.append(finding(
                        "container-exit", f"{name}@{x.get('ExitedAt')}", "high",
                        f"container {name} {'was killed: out of memory' if oom == 'true' else f'crashed (exit {code})'}",
                        category="service", body=lambda n=name: container_errors(rt, n)))
            cur[name] = rec
        self.state["containers"] = cur
        return out

    def memory(self) -> list[dict]:
        mi = {k: int(v.split()[0]) * 1024 for k, v in (line.split(":", 1) for line in read("/proc/meminfo").splitlines())}
        out, (w, h) = [], self.cfg["memory"]["available"]
        pct = 100 * mi["MemAvailable"] / mi["MemTotal"]
        if sev := grade(pct, w, h, self.held("low-memory", "ram"), 2, lower_is_worse=True):
            out.append(finding("low-memory", "ram", sev, f"memory low: {gib(mi['MemAvailable'])} available ({pct:.0f}% of "
                               f"{gib(mi['MemTotal'])})", sustain=2, body=lambda: "largest: " + self.top("VmRSS"),
                               available_pct=round(pct, 1)))
        m = re.search(r"^full .*avg60=([\d.]+)", read("/proc/pressure/memory"), re.M)
        w, h = self.cfg["memory"]["pressure"]
        if m and (sev := grade(float(m.group(1)), w, h, self.held("memory-pressure", "ram"), 2)):
            out.append(finding("memory-pressure", "ram", sev, f"memory pressure: everything waited for memory "
                               f"{m.group(1)}% of the last minute", sustain=2,
                               body=lambda: "largest: " + self.top("VmRSS"), psi_full_avg60=float(m.group(1))))
        if mi.get("SwapTotal"):
            used = mi["SwapTotal"] - mi["SwapFree"]
            pct, (w, h) = 100 * used / mi["SwapTotal"], self.cfg["swap"]
            if sev := grade(pct, w, h, self.held("swap-full", "swap"), 3):
                out.append(finding("swap-full", "swap", sev, f"swap {pct:.0f}% full ({gib(used)} of {gib(mi['SwapTotal'])})",
                                   sustain=2, body=lambda: "most swapped: " + self.top("VmSwap"), used_pct=round(pct, 1)))
        return out

    def disks(self) -> list[dict]:
        out = []
        for m in self.cfg["mounts"]:
            path = m["path"]
            if not os.path.ismount(path):
                out.append(finding("disk-space", path, "high", f"{path} is not mounted", sustain=2, body=m.get("note", "")))
                continue
            s = os.statvfs(path)
            used = (s.f_blocks - s.f_bfree) * s.f_frsize
            free = s.f_bavail * s.f_frsize
            pct = 100 * used / (used + free) if used + free else 0
            if sev := grade(pct, m.get("warn", 85), m.get("crit", 95), self.held("disk-space", path), 1):
                out.append(finding("disk-space", path, sev, f"{path} {pct:.0f}% full, {gib(free)} free",
                                   body=m.get("note", ""), used_pct=round(pct, 1)))
        return out

    def temps(self) -> list[dict]:
        out, t = [], self.cfg["temps"]
        conf = {(c.get("chip"), c.get("sensor")): c for c in (self.cfg.get("cpu_temp"), self.cfg.get("disk_temp")) if c}
        for h in sorted(Path("/sys/class/hwmon").glob("*")):
            chip = read(h / "name")
            dev = os.path.basename(os.path.realpath(h / "device")) if (h / "device").exists() else h.name
            for inp in sorted(h.glob("temp*_input")):
                base = str(inp)[: -len("_input")]
                label = read(base + "_label") or inp.name.split("_")[0]
                if c := conf.get((chip, label)):
                    warn, high = c["warn"], c["crit"]
                else:
                    crit = read(base + "_crit")
                    if not crit.lstrip("-").isdigit() or not 0 < int(crit) / 1000 < 200:
                        continue
                    warn, high = int(crit) / 1000 - t["margin_warn"], int(crit) / 1000 - t["margin_high"]
                try:
                    v = int(read(inp)) / 1000
                except ValueError:   # the sensor sleeps with its device
                    continue
                key = f"{chip}:{dev}:{label}"
                if sev := grade(v, warn, high, self.held("temperature", key), 3):
                    out.append(finding("temperature", key, sev, f"{FRIENDLY.get(chip, chip)} {label} {v:.0f}°C (warn "
                                       f"{warn:.0f}, high {high:.0f})", category="hardware",
                                       sustain=3 if sev == "warn" else 2, celsius=v))
        return out

    def writes(self) -> list[dict]:
        out, w = [], self.cfg["writes"]
        boot = read("/proc/sys/kernel/random/boot_id")
        hist = self.state.setdefault("writes", {})
        if hist.get("boot") != boot:   # the kernel's counters start over
            hist.clear()
            hist["boot"] = boot
        for dev, e in self.cfg["endurance"].items():
            fields = read(f"/sys/block/{dev}/stat").split()
            if len(fields) < 7:
                continue
            sectors, budget = int(fields[6]), e["tbw"] * 1e12 / (e["years"] * 365)   # bytes a day the rating allows
            s = hist.setdefault(dev, [])
            if not s or self.now - s[-1][0] >= 300:
                s.append([self.now, sectors])
            s[:] = [x for x in s if x[0] >= self.now - 90000]
            for window, least, times, sev in ((21600, 10800, w["high_pace"], "high"), (86400, 43200, w["warn_pace"], "warn")):
                first = next((x for x in s if x[0] >= self.now - window), None)
                if not first or self.now - first[0] < least:
                    continue
                written, took = (sectors - first[1]) * 512, self.now - first[0]
                a_day = written / took * 86400
                if a_day >= times * budget:
                    out.append(finding("ssd-writes", dev, sev, f"{dev} wrote {written / 1e12:.2f} TB in {span(took)}: "
                                       f"{a_day / 1e12:.1f} TB a day, {a_day / budget:.0f}× its endurance budget",
                                       category="hardware", tb_per_day=round(a_day / 1e12, 2),
                                       body=f"budget {budget / 1e9:.0f} GB a day ({e['tbw']} TBW over {e['years']} years). Look "
                                            "for core dumps (coredumpctl), a crash loop, logs, a sync."))
                    break
        return out


def journal_tail(unit: str, flag: list[str], n: int = 3) -> str:
    try:
        out = run(["journalctl", *flag, "-u", unit, "-n", str(n), "-o", "cat", "--no-pager"])
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        return ""
    return " | ".join(line.strip()[:160] for line in out.splitlines() if line.strip())


def container_errors(runtime: str, name: str) -> str:
    try:
        r = subprocess.run([runtime, "logs", "--tail", "400", name], capture_output=True, text=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    lines = [line for line in (r.stdout + r.stderr).splitlines()
             if re.search(r"(?i)(error|fatal|exception|panic|killed|out ?of ?memory)", line)
             and "HeapDumpOnOutOfMemoryError" not in line]   # a flag in every Java service's first line
    return " | ".join(line.strip()[:160] for line in lines[-3:])


class Health(threading.Thread):
    """Runs the checks and turns findings into alerts through `emit`. State lives in triage's database, so a restart
    neither repeats nor forgets an open finding."""

    def __init__(self, cfg: dict, store, emit, redact=lambda s: s) -> None:
        super().__init__(daemon=True)
        self.c, self.store, self.emit, self.redact = settings(cfg), store, emit, redact
        try:
            self.state = json.loads(store.get("health") or "{}")
        except ValueError:
            self.state = {}

    def once(self, now: float | None = None) -> list[dict]:
        now, state = now or time.time(), self.state
        ck, findings, ran = Checks(self.c, state, now), [], set()
        for name, rules in RULES.items():   # containers before memory, which names them
            try:
                findings += getattr(ck, name)()
                ran.update(rules)
                state.get("errors", {}).pop(name, None)
            except Exception as e:  # noqa: BLE001 — one broken check must not stop the others
                log_error(f"health {name}")
                state.setdefault("errors", {})[name] = f"{type(e).__name__}: {e}"[:200]
        checks, due, seen = state.setdefault("checks", {}), [], set()
        for f in findings:
            k = f"{f['rule']}|{f['key']}"
            seen.add(k)
            c = checks.setdefault(k, {"bad": 0, "good": 0, "sev": None, "first": now})
            c.update(bad=c["bad"] + 1, good=0, title=f["title"], last=now)
            if c["bad"] < f["sustain"]:
                continue
            if rank(f["severity"]) > rank(c["sev"] or ""):
                c.update(sev=f["severity"], sent=now)
                due.append(f)
            elif now - c.get("sent", now) >= self.c["remind"]:
                c["sent"] = now
                due.append({**f, "title": f"{f['title']} (for {span(now - c['first'])} now)"})
        for k, c in list(checks.items()):
            rule, key = k.split("|", 1)
            if k in seen or rule not in ran:
                continue
            c.update(bad=0, good=c.get("good", 0) + 1)
            if not c["sev"]:
                del checks[k]
            elif c["good"] >= self.c["resolve_after"]:
                due.append(finding(rule, key, "info", f"over after {span(now - c['first'])}: {c['title']}",
                                   category="resolved", resolved_from=c["sev"]))
                del checks[k]
        done = state.setdefault("events", {})
        for e in ck.events:
            if e["key"] not in done:
                done[e["key"]] = now
                due.append(e)
        state["events"] = {k: t for k, t in done.items() if t >= now - 7 * 86400}
        state["last_run"] = now
        for f in due:
            body = f["body"]() if callable(f["body"]) else f["body"]
            self.emit({"ts": now, "severity": f["severity"], "source": "health", "rule": f["rule"], "category": f["category"],
                       "fp": "", "key": f["key"], "title": self.redact(f["title"])[:200],
                       "detail": {**f["detail"], "message": self.redact(body or "")}})
        self.store.put("health", json.dumps(state))
        return due

    def open(self) -> list[dict]:
        return [{"rule": k.split("|", 1)[0], "key": k.split("|", 1)[1], "severity": c["sev"], "title": c["title"],
                 "since": c["first"]} for k, c in sorted(self.state.get("checks", {}).items()) if c.get("sev")]

    def run(self) -> None:
        while True:
            try:
                self.once()
            except Exception:  # noqa: BLE001
                log_error("health")
            time.sleep(float(self.c["interval"]))
