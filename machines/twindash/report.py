"""Tells an observe-ai server about this machine, and carries out what the machine's own file lets it ask.

  report run                  report every [observe].every seconds, faster while somebody looks at the machine
  report once [--dry-run]     one report; --dry-run prints it and sends nothing
  report status               what the server answers, and what it may ask for
  report install|uninstall    the systemd user unit twindash-report.service

One request does all of it: resources, checks, jobs and new alerts go out, and what somebody asked for in the dashboard
comes back. The server cannot reach in, and the machine opens no port for it. A request names one verb and one job (or
alert). It is carried out only when [observe.allow] of this file lists that job under that verb, and refused
otherwise, whatever the server says. Nothing is allowed until the file says so:

  [observe]
  url = "http://127.0.0.1:4990"
  token_file = "~/.config/twindash/observe-ai.token"     # a token with the role "machine"
  [observe.allow]
  restart = ["user:shop.service", "container:shop-*"]
  start = ["user:nightly-*.service"]
  stop = []
  alerts = true                                          # acknowledge, mute and judge again

Only the login user's units and containers can be named: a system unit would need root, which twindash never has."""
from __future__ import annotations

import fnmatch
import json
import os
import platform
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path

from .config import expand
from .triage import settings as triage_settings
from .util import http, jget, log_error, read

UNIT = "twindash-report.service"
VERBS = ("start", "stop", "restart")
ALERT_VERBS = ("ack", "mute", "unmute", "judge")
HISTORY = 7 * 86400      # alerts sent on first contact
CHANGING = 3600          # a verdict may still be added to an alert this young, so it is sent again


class Reporter:
    def __init__(self, cfg: dict) -> None:
        self.cfg, self.o = cfg, cfg["observe"]
        self.url = str(self.o["url"]).rstrip("/")
        self.name = self.o["name"] or cfg["machine"]["name"]
        self.allow = self.o["allow"]
        t = triage_settings(cfg)
        self.feeds = f"http://127.0.0.1:{cfg['exporter']['port']}/api/live"
        self.triage = f"http://127.0.0.1:{t['port']}" if t["enabled"] and self.o["alerts"] else ""
        self.runtime = cfg["containers"]["runtime"] or cfg["stack"]["runtime"]
        self.after = -1          # the newest alert the server has; it says so in every answer
        self.results: list[dict] = []
        self.jobs: dict[str, dict] = {}
        self.said = ""

    # ---- what goes out ------------------------------------------------------------------------------------------
    def feed(self, name: str, errors: list[str]) -> dict:
        d = jget(f"{self.feeds}/{name}", timeout=5)
        if d is None:
            if not errors:
                errors.append("the exporter does not answer (twindash status)")
            return {}
        if d.get("error"):
            errors.append(f"{name}: {d['error']}"[:200])
        return d

    def can(self, job: str) -> list[str]:
        """The verbs this machine's file allows for a job."""
        if job.startswith("system:") or job == f"user:{UNIT}":
            return []
        return [v for v in VERBS if any(fnmatch.fnmatchcase(job, p) for p in self.allow.get(v) or ())]

    def body(self) -> dict:
        errors: list[str] = []
        res, checks, units, ctrs = (self.feed(n, errors) for n in ("resources", "checks", "jobs", "containers"))
        jobs = [{k: r.get(k) for k in ("id", "kind", "name", "description", "state", "sub", "result", "exit", "enabled",
                                       "type", "since", "restarts", "mem", "cpu", "timer", "runs", "next", "last", "level")}
                for r in units.get("rows") or []]
        jobs += [{"id": f"container:{r['name']}", "kind": "container", "name": r["name"], "description": r.get("image") or "",
                  "state": r.get("state") or "", "sub": r.get("status") or "", "mem": r.get("mem"), "cpu": r.get("cpu"),
                  "group": r.get("project") or "", "exit": None if r.get("state") == "running" else r.get("exit"),
                  "level": 0 if r.get("level") == 1 and r.get("state") in ("exited", "created") else r.get("level") or 0}
                 for r in ctrs.get("rows") or [] if r.get("name")]
        for j in jobs:
            j["can"] = self.can(j["id"])
        self.jobs = {j["id"]: j for j in jobs}
        osr = dict(line.split("=", 1) for line in read("/etc/os-release").splitlines() if "=" in line)
        out = {
            "version": 1, "machine": self.name, "sent_at": time.time(), "every": float(self.o["every"]), "errors": errors,
            "facts": {"description": self.cfg["machine"].get("description") or "", "os": osr.get("PRETTY_NAME", "").strip('"'),
                      "kernel": platform.release(), "cpus": res.get("cpus"), "uptime": res.get("uptime"), "load": res.get("load"),
                      "temps": res.get("temps") or {}},
            "resources": res.get("rows") or [], "checks": checks.get("rows") or [], "jobs": jobs,
            "alert_verbs": list(ALERT_VERBS) if self.triage and self.allow.get("alerts") else [],
            "results": self.results,
        }
        if self.triage and self.after >= 0:
            out.update(self.alerts(errors))
        return out

    def alerts(self, errors: list[str]) -> dict:
        since = time.time() - (HISTORY if self.after == 0 else CHANGING)
        rows: dict[int, dict] = {}
        for q in ({"after": self.after, "since": since if self.after == 0 else 0, "oldest": 1, "limit": 200},
                  {"since": time.time() - CHANGING, "limit": 100}):
            got = jget(f"{self.triage}/api/alerts?{urllib.parse.urlencode(q)}", timeout=5)
            if got is None:
                errors.append("triage does not answer (twindash triage status)")
                return {}
            rows.update({a["id"]: a for a in got if a.get("severity") != "digest"})
        waiting = jget(f"{self.triage}/api/unacked", timeout=5)
        keep = ("message", "template", "ident", "unit", "count", "samples", "verdict")
        return {"alerts": [{**{k: a.get(k) for k in ("id", "ts", "severity", "source", "rule", "category", "fp", "key", "title")},
                            "acked": bool(a.get("acked")),
                            "detail": {k: v for k, v in (a.get("detail") or {}).items() if k in keep}}
                           for _, a in sorted(rows.items())],
                **({"unacked": waiting["ids"], "unacked_from": waiting["from"], "newest_alert": waiting["newest"]} if waiting else {})}

    # ---- what comes back ----------------------------------------------------------------------------------------
    def do(self, r: dict) -> dict:
        """One request → its result. Every way out of here says what happened."""
        verb, target = str(r.get("verb") or ""), str(r.get("target") or "")
        try:
            if verb in ALERT_VERBS:
                ok, text = self.alert(verb, target, r.get("args") or {})
            elif verb in VERBS:
                ok, text = self.job(verb, target)
            else:
                ok, text = False, f"refused: {verb!r} is nothing this machine does"
        except Exception as e:  # noqa: BLE001 — the server waits for an answer
            log_error("report request")
            ok, text = False, f"{type(e).__name__}: {e}"
        print(f"{verb} {target}, asked by {r.get('by') or '?'}: {'done' if ok else 'not done'} — {text}", flush=True)
        return {"id": r.get("id"), "ok": ok, "message": text[:500], "at": time.time()}

    def job(self, verb: str, target: str) -> tuple[bool, str]:
        job = self.jobs.get(target)
        if not job:
            return False, "refused: no such job on this machine"
        if verb not in self.can(target):
            return False, f"refused: [observe.allow] {verb} does not list {target}"
        scope, name = target.split(":", 1)
        cmd = [self.runtime, verb, name] if scope == "container" else ["systemctl", "--user", verb, "--", name]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
        if r.returncode:
            return False, f"exit {r.returncode}: {(r.stderr or r.stdout).strip()[-400:]}"
        return True, f"{verb} {name}"

    def alert(self, verb: str, target: str, args: dict) -> tuple[bool, str]:
        if not (self.triage and self.allow.get("alerts")):
            return False, "refused: [observe.allow] alerts is off"
        if verb == "ack":
            ids = [int(i) for i in args.get("ids") or []][:500]
            done = sum(http(f"{self.triage}/api/ack?id={i}", timeout=10, method="POST")[0] == 200 for i in ids)
            return done == len(ids), f"{done} of {len(ids)} acknowledged"
        if verb == "judge":
            path, q = "/api/judge", {"fp": target}
        else:
            days = 0 if verb == "unmute" else min(max(float(args.get("days") or 30), 0.01), 365)
            path, q = "/api/mute", {"fp": target, "days": days, "reason": str(args.get("reason") or "")[:200]}
        if not (target and all(c in "0123456789abcdef" for c in target)):
            return False, "refused: that is not a pattern"
        st, raw, _ = http(f"{self.triage}{path}?{urllib.parse.urlencode(q)}", timeout=10, method="POST")
        if st != 200:
            return False, f"triage answered {st or 'nothing'}"
        d = json.loads(raw)
        return bool(d.get("ok")), str(d.get("message") or "")

    # ---- the round trip -----------------------------------------------------------------------------------------
    def token(self) -> str:
        return Path(expand(self.o["token_file"])).read_text().strip()

    def send(self, body: dict) -> dict:
        st, raw, _ = http(f"{self.url}/api/machines/report", timeout=20, body=body,
                          headers={"authorization": f"Bearer {self.token()}"})
        if st == 200:
            return json.loads(raw)
        try:
            why = json.loads(raw)["error"]["message"]
        except (ValueError, KeyError, TypeError):
            why = raw[:200].decode(errors="replace")
        raise RuntimeError(f"{self.url}: {f'{st} {why}' if st else 'does not answer'}")

    def once(self) -> dict:
        sent = len(self.results)
        answer = self.send(self.body())
        del self.results[:sent]
        self.after = int(answer.get("alerts_after") or 0)
        self.results += [self.do(r) for r in answer.get("requests") or []]
        return answer

    def say(self, text: str) -> None:
        if text != self.said:   # once per change, not once per try
            print(text, flush=True)
            self.said = text

    def run(self) -> int:
        wait = every = float(self.o["every"])
        while True:
            try:
                first = self.after < 0
                answer = self.once()
                self.say(f"reporting {self.name} to {self.url}")
                # straight away again: with the alerts after the first contact, or to say what became of a request
                wait = 1.0 if first or self.results else max(1.0, min(float(answer.get("next") or every), every))
            except Exception as e:  # noqa: BLE001 — a server that is down must not end the reporter
                self.say(f"not reporting: {e}")
                wait = min(max(wait, every) * 2, 300)
            time.sleep(wait)


def unit(cfg: dict) -> str:
    return f"""[Unit]
Description=twindash report: this machine in observe-ai at {cfg['observe']['url']}
After=network-online.target twindash-exporter.service

[Service]
ExecStart={cfg['machine']['python']} -m twindash report run --config {cfg['_path']}
WorkingDirectory={Path(__file__).resolve().parent.parent}
Environment=LANG=C.UTF-8 PYTHONUNBUFFERED=1 PATH={expand('~/.local/bin')}:/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
"""


def systemctl(*args: str) -> int:
    r = subprocess.run(["systemctl", "--user", *args], capture_output=True, text=True, check=False)
    if r.returncode:
        print(r.stderr.strip(), file=sys.stderr)
    return r.returncode


def main(cfg: dict, argv: list[str]) -> int:
    cmd = argv[0] if argv else "status"
    if cmd not in ("run", "once", "status", "install", "uninstall"):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    path = Path(expand("~/.config/systemd/user")) / UNIT
    if cmd == "uninstall":
        systemctl("disable", "--now", UNIT)
        path.unlink(missing_ok=True)
        return systemctl("daemon-reload")
    rep = Reporter(cfg)
    if cmd == "once" and "--dry-run" in argv:
        rep.after = 0
        print(json.dumps(rep.body(), indent=1, ensure_ascii=False))
        return 0
    if not rep.url:
        print("[observe] url is empty in the machine file: nothing to report to", file=sys.stderr)
        return 2
    try:
        rep.token()
        mode = os.stat(expand(rep.o["token_file"])).st_mode
        if mode & 0o077:
            print(f"others can read {rep.o['token_file']}: chmod 600 it", file=sys.stderr)
            return 2
    except OSError as e:
        print(f"no token: {e}", file=sys.stderr)
        return 2
    if cmd == "install":
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(unit(cfg))
        return systemctl("daemon-reload") or systemctl("enable", UNIT) or systemctl("restart", UNIT)
    if cmd == "run":
        return rep.run()
    try:
        if cmd == "once":
            rep.once()
            if rep.results:
                rep.once()
            print(f"reported {len(rep.jobs)} jobs to {rep.url} as {rep.name}")
        else:
            who = jget_auth(f"{rep.url}/api/auth/me", rep.token())
            tenant = (who.get("tenant") or {}).get("id")
            print(f"{rep.url}: signed in as {who.get('name')}, role {who.get('role')}, tenant {tenant}")
            for v in VERBS:
                print(f"  {v:<8} {', '.join(rep.allow.get(v) or []) or 'nothing'}")
            print(f"  alerts   {'acknowledge, mute, judge' if rep.allow.get('alerts') else 'read only'}")
    except (RuntimeError, ValueError) as e:
        print(e, file=sys.stderr)
        return 1
    return 0


def jget_auth(url: str, token: str) -> dict:
    st, raw, _ = http(url, timeout=10, headers={"authorization": f"Bearer {token}"})
    if st != 200:
        raise RuntimeError(f"{url}: {st or 'does not answer'}")
    return json.loads(raw)
