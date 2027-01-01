#!/usr/bin/env python3
"""Forward Grok Bot's on-machine activity into the local agents-observe dashboard.

Grok Bot's chats run on its cloud computer. This box never receives those
transcripts, and the desktop app fires no hooks. The activity that does land
here is the local-exec daemon (connected / dropped) and each approved local
tool, recorded in ~/.grokbot/local-tool-approvals.json. This process posts
those into agents-observe the same way the Claude Code hook posts an event:
one envelope per occurrence, loopback only.

Cloud chat history is not pulled. `grok sessions list` still cannot read it
on this login (the session-search token is rejected), and Enterprise
OpenTelemetry export is a team setting this machine does not have.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

HOME = Path.home()
ROOT = HOME / ".grokbot"
APPROVALS = ROOT / "local-tool-approvals.json"
SETTINGS = ROOT / "settings.json"
DAEMON_LOG = ROOT / "local-exec-daemon.log"
STATE_PATH = HOME / ".local/share/agents-observe/grok-bot-bridge-state.json"
from identity import ROOT as STATE, enrich

API = "http://127.0.0.1:4990/api"
NAMESPACE = uuid.UUID("6f0c1c3e-7a4e-5b1d-9c2a-0a0b0c0d0e0f")
POLL_SECONDS = 2
TARGET_CAP = 4000


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return default


def account_scope() -> str:
    settings = load_json(SETTINGS, {})
    scope = settings.get("activeAccountScope") if isinstance(settings, dict) else None
    if isinstance(scope, str) and scope:
        return scope
    return "unsigned"


def session_id(scope: str) -> str:
    return str(uuid.uuid5(NAMESPACE, "grok-bot:" + scope))


def load_state() -> dict:
    state = load_json(STATE_PATH, {})
    if not isinstance(state, dict):
        state = {}
    state.setdefault("posted", [])
    state.setdefault("log_offset", 0)
    return state


def save_state(state: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE_PATH)


def post(envelope: dict) -> None:
    token = dict(
        line.split("=", 1) for line in (STATE / ".env").read_text().splitlines()
    )["INGEST"]
    body = json.dumps(envelope).encode()
    req = urllib.request.Request(
        API.rstrip("/") + "/events",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + token,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp.read()
    except urllib.error.HTTPError as err:
        # A duplicate signature is still stored. Anything else is retried next poll.
        if err.code not in (200, 201):
            raise


def base_envelope(
    scope: str, hook: str, when_ms: int, payload: dict, *, opening: bool
) -> dict:
    sid = session_id(scope)
    envelope = {
        "agentClass": "grok-bot",
        "sessionId": sid,
        "agentId": "grok-bot:" + scope[:12],
        "hookName": hook,
        "cwd": str(HOME),
        "timestamp": when_ms,
        "payload": payload,
        "_meta": {
            "session": {"slug": "grok-bot", "startCwd": str(HOME)},
            "agent": {
                "name": "Grok Bot",
                "description": "Desktop app local-exec activity on this machine",
                "type": "grok-bot",
            },
            "project": {"slug": "grok-bot"},
        },
    }
    if opening:
        envelope["flags"] = {"resolveProject": True}
    payload["source"] = "grok-bot"
    if "tool_input" in payload:
        payload["input"] = payload.pop("tool_input")
    return enrich(
        envelope,
        str(HOME),
        APPROVALS if hook == "PostToolUse" else DAEMON_LOG,
        agent=envelope["_meta"]["agent"],
    )


def sync_approvals(state: dict, scope: str) -> None:
    doc = load_json(APPROVALS, {})
    items = doc.get("approvals") if isinstance(doc, dict) else None
    if not isinstance(items, list):
        return
    posted = set(state["posted"])
    opened = "session-start:" + scope in posted
    for item in items:
        if not isinstance(item, dict):
            continue
        approval_id = item.get("id")
        action = item.get("action")
        if not isinstance(approval_id, str) or not isinstance(action, str):
            continue
        when = item.get("recordedAtMs")
        when_ms = (
            int(when) if isinstance(when, (int, float)) else int(time.time() * 1000)
        )
        if not opened:
            post(
                base_envelope(
                    scope,
                    "SessionStart",
                    max(0, when_ms - 1),
                    {
                        "hook_event_name": "SessionStart",
                        "session_id": session_id(scope),
                        "cwd": str(HOME),
                        "source": "local-exec",
                    },
                    opening=True,
                )
            )
            posted.add("session-start:" + scope)
            opened = True
        key = "approval:" + approval_id
        if key in posted:
            continue
        target = item.get("target")
        if not isinstance(target, str):
            target = ""
        if len(target) > TARGET_CAP:
            target = target[:TARGET_CAP] + " …[truncated]"
        post(
            base_envelope(
                scope,
                "PostToolUse",
                when_ms,
                {
                    "hook_event_name": "PostToolUse",
                    "session_id": session_id(scope),
                    "cwd": str(HOME),
                    "tool_name": action,
                    "tool_input": {"target": target},
                    "approval_id": approval_id,
                },
                opening=False,
            )
        )
        posted.add(key)
    state["posted"] = sorted(posted)


def sync_log(state: dict, scope: str) -> None:
    try:
        size = DAEMON_LOG.stat().st_size
    except OSError:
        return
    offset = int(state.get("log_offset") or 0)
    if offset > size:
        offset = 0
    with DAEMON_LOG.open("r", errors="replace") as handle:
        handle.seek(offset)
        chunk = handle.read()
        state["log_offset"] = handle.tell()
    if not chunk:
        return
    now_ms = int(time.time() * 1000)
    for line in chunk.splitlines():
        if " connected after " in line:
            hook, note = "Notification", "local-exec connected"
        elif " ended error " in line or " watch stream failed" in line:
            hook, note = "Notification", "local-exec disconnected"
        else:
            continue
        post(
            base_envelope(
                scope,
                hook,
                now_ms,
                {
                    "hook_event_name": hook,
                    "session_id": session_id(scope),
                    "cwd": str(HOME),
                    "message": note,
                    "source": "local-exec-daemon.log",
                },
                opening=False,
            )
        )


def main() -> None:
    while True:
        state = load_state()
        scope = account_scope()
        try:
            sync_approvals(state, scope)
            sync_log(state, scope)
            save_state(state)
        except (OSError, urllib.error.URLError, TimeoutError, ValueError):
            # The dashboard may be down for a restart. Keep the last good state
            # and try the same records again.
            print("Local bridge will retry", flush=True)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
