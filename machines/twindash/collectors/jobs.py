"""What runs on this machine: systemd services and timers, the login user's and the system's, each with its state,
since when, restarts, memory and CPU time. Listed are the units somebody here set up (files under /etc/systemd/system,
~/.config/systemd/user, Quadlets) and whatever failed; a distribution's own services are left out until they fail.
Containers have their own collector; platform.py puts the two lists together."""
from __future__ import annotations

import json
import re
import subprocess
import time
from pathlib import Path

from ..util import Counter

DISCOVER = 60   # seconds between full listings: hundreds of units, of which a few dozen matter
SCOPES = {"user": ["--user"], "system": []}
PROPS = ("Id,Description,LoadState,ActiveState,SubState,Result,UnitFileState,FragmentPath,SourcePath,Type,Restart,"
         "NRestarts,MemoryCurrent,CPUUsageNSec,ExecMainStatus,ActiveEnterTimestamp,InactiveEnterTimestamp,Triggers,"
         "TriggeredBy")
# names made up for one run: health checks (64 hex digits), desktop apps, transient and D-Bus units
PASSING = re.compile(r"^(?:[0-9a-f]{64}-|app-|run-|dbus-:|drkonqi|systemd-coredump@|xdg-desktop-portal)")


def ask(scope: str, *args: str) -> str:
    r = subprocess.run(["systemctl", *SCOPES[scope], *args], capture_output=True, text=True, timeout=20, check=False)
    if r.returncode and not r.stdout:
        raise RuntimeError(f"systemctl {scope} {args[0]}: {r.stderr.strip()[:200]}")
    return r.stdout


def blocks(text: str) -> list[dict[str, str]]:
    """`systemctl show a b c` → one dict per unit."""
    out = []
    for part in text.split("\n\n"):
        d = dict(line.split("=", 1) for line in part.splitlines() if "=" in line)
        if d.get("Id"):
            out.append(d)
    return out


def stamp(v: str | None) -> float | None:
    """--timestamp=unix writes @1798563232."""
    return float(v[1:]) if v and v.startswith("@") and v[1:].isdigit() else None


def number(v: str | None) -> int | None:
    return int(v) if v and v.isdigit() and int(v) < 2**63 else None   # 2^64-1 and "[not set]" are "unknown"


def usec(v) -> float | None:
    return v / 1e6 if isinstance(v, (int, float)) and 0 < v < 2**62 else None


class Jobs:
    def __init__(self, cfg: dict) -> None:
        j = cfg["jobs"]
        self.include = re.compile(j["include"]) if j["include"] else None
        self.exclude = re.compile(j["exclude"]) if j["exclude"] else None
        self.scopes = [s for s in j["scopes"] if s in SCOPES]
        home = str(Path.home())
        self.own = (f"{home}/.config/", "/etc/systemd/system/", "/etc/containers/systemd/")
        self.cpu = Counter()
        self.known: dict[str, list[str]] = {}   # scope → units worth asking about, looked up afresh every DISCOVER
        self.looked = 0.0
        self.rows: list[dict] = []
        self.error = ""

    def listed(self, d: dict[str, str]) -> bool:
        name = d["Id"]
        if self.exclude and self.exclude.search(name):
            return False
        if self.include and self.include.search(name):
            return True
        # an override in ~/.config/…/x.service.d says nothing about where the unit itself comes from
        mine = any((d.get(k) or "").startswith(self.own) for k in ("FragmentPath", "SourcePath"))
        return mine or d.get("ActiveState") == "failed"

    def names(self, scope: str) -> list[str]:
        """Loaded units, and installed ones that systemd hasn't loaded because nothing asked for them yet."""
        out = set()
        for line in ask(scope, "list-units", "--type=service,timer", "--all", "--plain", "--no-legend", "--full").splitlines():
            if line.split():
                out.add(line.split()[0])
        for line in ask(scope, "list-unit-files", "--type=service,timer", "--no-legend", "--full").splitlines():
            f = line.split()
            if len(f) > 1 and f[1] not in ("alias", "transient", "masked") and "@." not in f[0]:
                out.add(f[0])
        return sorted(n for n in out if not PASSING.match(n))

    def timers(self, scope: str) -> dict[str, dict]:
        try:
            rows = json.loads(ask(scope, "list-timers", "--all", "--output=json") or "[]")
        except ValueError:   # before systemd 255 there is no JSON here; the times stay empty
            return {}
        return {r["unit"]: {"next": usec(r.get("next")), "last": usec(r.get("last")), "runs": r.get("activates")}
                for r in rows if r.get("unit")}

    def sample(self) -> list[dict]:
        rows, errors = [], []
        full = time.monotonic() - self.looked >= DISCOVER or not self.known
        if full:
            self.looked = time.monotonic()
        for scope in self.scopes:
            try:
                if full or scope not in self.known:
                    names = self.names(scope)
                else:
                    failed = ask(scope, "list-units", "--type=service,timer", "--failed", "--plain", "--no-legend", "--full")
                    names = sorted({*self.known[scope], *(line.split()[0] for line in failed.splitlines()
                                                          if line.split() and not PASSING.match(line.split()[0]))})
                when = self.timers(scope)
                units = []
                for i in range(0, len(names), 200):
                    units += blocks(ask(scope, "show", *names[i:i + 200], f"--property={PROPS}", "--timestamp=unix"))
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as e:
                errors.append(str(e)[:200])
                continue
            units = [d for d in units if d.get("LoadState") == "loaded" and self.listed(d)]
            self.known[scope] = [d["Id"] for d in units]
            rows += [self.row(scope, d, when.get(d["Id"], {})) for d in units]
        self.rows, self.error = sorted(rows, key=lambda r: (r["level"] == 0, r["name"])), "; ".join(errors)
        return self.rows

    def row(self, scope: str, d: dict[str, str], when: dict) -> dict:
        name, state = d["Id"], d.get("ActiveState", "")
        kind = name.rsplit(".", 1)[1]
        jid = f"{scope}:{name}"
        cpu = number(d.get("CPUUsageNSec"))
        rate = self.cpu.rate(jid, cpu / 1e9 if cpu is not None and state == "active" else None)
        up = stamp(d.get("ActiveEnterTimestamp"))
        down = stamp(d.get("InactiveEnterTimestamp"))
        return {
            "id": jid, "kind": kind, "scope": scope, "name": name, "description": d.get("Description", ""),
            "state": state, "sub": d.get("SubState", ""), "result": d.get("Result", ""),
            "exit": number(d.get("ExecMainStatus")), "enabled": d.get("UnitFileState", ""), "type": d.get("Type", ""),
            "since": up if state in ("active", "reloading") else down, "restarts": number(d.get("NRestarts")),
            "mem": number(d.get("MemoryCurrent")) if state == "active" else None,
            "cpu": round(100 * rate, 2) if rate is not None else None, "cpu_seconds": round(cpu / 1e9, 1) if cpu else None,
            "timer": next((t for t in (d.get("TriggeredBy") or "").split() if t.endswith(".timer")), "") if kind == "service" else "",
            "runs": when.get("runs") or "", "next": when.get("next"),
            "last": when.get("last") if kind == "timer" else (up or down),
            "level": self.level(kind, d),
        }

    @staticmethod
    def level(kind: str, d: dict[str, str]) -> int:
        state = d.get("ActiveState")
        if state == "failed":
            return 2
        # meant to run always, and does not
        always = kind == "service" and d.get("UnitFileState") == "enabled" and d.get("Type") not in ("oneshot", "dbus")
        if state == "inactive" and always and d.get("Restart") == "always":
            return 1
        return 1 if state == "activating" and (number(d.get("NRestarts")) or 0) >= 3 else 0

    def feed(self) -> list[dict]:
        now = time.time()
        return [{**r, "age": now - r["since"] if r["since"] else None} for r in self.rows]
