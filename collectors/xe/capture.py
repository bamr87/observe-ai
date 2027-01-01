"""Keep legacy metadata separate from authenticated conversation capture."""

from messages import message
from details import context, protected_input, tool_input, tool_result
from tool_details import codex_input, output_fields, sensitive
from datetime import datetime
from http.client import HTTPConnection, HTTPException
from pathlib import Path
import json
import os
import re
import time
import uuid

from identity import ROOT, enrich

SESSIONS = Path.home() / ".codex/sessions"
EVENTS = {
    "user_message": "UserPromptSubmit",
    "task_complete": "Stop",
    "turn_aborted": "Stop",
    "context_compacted": "PostCompact",
}
CALLS = ("function_call", "custom_tool_call", "local_shell_call")


def label(value, fallback):
    return (
        value
        if isinstance(value, str) and re.fullmatch(r"[\w.:-]{1,100}", value)
        else fallback
    )


def event(record, state, offset, private=False):
    kind, data = record.get("type"), record.get("payload")
    if not isinstance(data, dict):
        return None
    subtype = data.get("type")
    stamp = int(datetime.fromisoformat(record["timestamp"]).timestamp() * 1000)
    payload = {"source": "codex-local", "record_offset": offset}
    detail = message(record) if private else None
    if kind == "session_meta":
        sid = str(uuid.UUID(data["id"]))
        if sid != state["id"] or "project" in state:
            return None
        state["project"] = label(Path(data.get("cwd") or "local").name, "local")
        state["cwd"] = data.get("cwd")
        hook = "SessionStart"
    elif detail:
        hook, fields = detail
        payload.update(fields)
    elif kind == "event_msg" and subtype in EVENTS:
        hook = EVENTS[subtype]
    elif kind == "response_item" and subtype in CALLS:
        hook = "PreToolUse"
        ref = label(data.get("call_id"), str(offset))
        name = label(
            data.get("name"), "shell" if subtype == "local_shell_call" else "tool"
        )
        # The IDE wraps many calls in exec. Retain only recognized tool names.
        if name == "exec" and isinstance(data.get("input"), str):
            nested = re.findall(
                r"\btools\.(exec_command|write_stdin|apply_patch|view_image|web__run)\s*\(",
                data["input"],
            )
            if nested:
                name = nested[0]
        if private:
            fields = codex_input(data)
            payload.update(fields)
            args = data.get("arguments") or data.get("action") or data.get("input")
            if not fields.get("exec_script") or "[truncated]" in fields["exec_script"]:
                payload.update(tool_input(name, args))
            if sensitive(fields) or protected_input(args):
                state.setdefault("sensitive", {})[ref] = True
        state["calls"][ref] = name
        payload.update(tool_name=name, tool_use_id=ref)
    elif kind == "response_item" and subtype in (
        "function_call_output",
        "custom_tool_call_output",
    ):
        ref = label(data.get("call_id"), str(offset))
        name = state["calls"].pop(ref, "tool")
        if private:
            hidden = state.get("sensitive", {}).pop(ref, False)
            payload.update(
                output_fields(name, data.get("output"), hidden=hidden, codex=True)
            )
            payload.update(tool_result(name, data.get("output"), hidden))
        hook = (
            "PostToolUseFailure"
            if data.get("status") == "failed" or payload.get("command_exit")
            else "PostToolUse"
        )
        payload.update(tool_name=name, tool_use_id=ref)
    elif kind == "event_msg" and subtype == "mcp_tool_call_end":
        ref = label(data.get("call_id"), str(offset))
        if ref in state["calls"]:
            return None
        hook = (
            "PostToolUseFailure"
            if "Err" in (data.get("result") or {})
            else "PostToolUse"
        )
        payload.update(
            tool_name="mcp__" + label(data["invocation"].get("tool"), "tool"),
            tool_use_id=ref,
        )
    else:
        return None
    if "project" not in state:
        return None
    sid = state["id"]
    if private:
        meta = context(data)
        if meta:
            payload["context"] = meta
        if subtype == "mcp_tool_call_end":
            args = data["invocation"].get("arguments")
            payload.update(tool_input(payload["tool_name"], args))
            payload.update(
                tool_result(
                    payload["tool_name"], data.get("result"), protected_input(args)
                )
            )
    if "tool_name" in payload:
        action = {
            "PreToolUse": "Started",
            "PostToolUse": "Returned",
            "PostToolUseFailure": "Failed",
        }[hook]
        payload["message"] = f"{action} · {payload['tool_name']}"
    elif not detail:
        payload["message"] = {
            "SessionStart": "Codex session started",
            "Stop": "Turn ended",
            "UserPromptSubmit": "Prompt submitted",
            "PostCompact": "Context compacted",
        }[hook]
    payload.update(session_id=sid, hook_event_name=hook)
    hints = {
        "session": {"slug": "Codex " + sid[-8:]},
        "project": {"slug": state["project"]},
    }
    item = {
        "sessionId": sid,
        "agentId": sid,
        "agentClass": "codex",
        "hookName": hook,
        "timestamp": stamp,
        "payload": payload,
        "_meta": hints,
    }
    return (
        enrich(item, state.get("cwd"), state.get("path"), state.get("parent"))
        if private
        else item
    )


def relay(port, token, files):
    checkpoint = ROOT / f"{port}.json"
    positions = json.loads(checkpoint.read_text()) if checkpoint.exists() else {}
    client = HTTPConnection("127.0.0.1", port, timeout=3)
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        for f in files:
            if (
                f.is_symlink()
                or not f.is_file()
                or not f.resolve().is_relative_to(SESSIONS)
            ):
                continue
            try:
                sid = str(uuid.UUID(f.stem[-36:]))
            except ValueError:
                continue
            size = f.stat().st_size
            pos = positions.get(sid, {})
            if pos.get("offset") == size:
                continue
            if not pos or pos["offset"] > size:
                pos = {"id": sid, "offset": 0, "calls": {}}
            with f.open("rb") as src:
                if port == 4990 and "path" not in pos:
                    first = json.loads(src.readline()).get("payload", {})
                    if first.get("id") == sid:
                        source = first.get("source")
                        if isinstance(source, dict):
                            pos["parent"] = (
                                (
                                    (source.get("subagent") or {}).get("thread_spawn")
                                    or {}
                                ).get("parent_thread_id")
                                if isinstance(source.get("subagent"), dict)
                                else None
                            )
                        pos.update(path=str(f), cwd=first.get("cwd"))
                src.seek(pos["offset"])
                count = 0
                while count < 100:
                    line = src.readline()
                    if not line.endswith(b"\n"):
                        break
                    try:
                        item = event(
                            json.loads(line),
                            pos,
                            pos["offset"],
                            private=(port == 4990 and bool(token)),
                        )
                    except (
                        ValueError,
                        TypeError,
                        KeyError,
                        AttributeError,
                        OverflowError,
                    ):
                        print(
                            "Skipped malformed record",
                            sid[-8:],
                            pos["offset"],
                            flush=True,
                        )
                        item = None
                    if item:
                        client.request(
                            "POST", "/api/events", json.dumps(item).encode(), headers
                        )
                        res = client.getresponse()
                        res.read()
                        if not 200 <= res.status < 300:
                            raise HTTPException(f"HTTP {res.status}")
                        count += 1
                    pos["offset"] = src.tell()
                if not count and not pos["offset"]:
                    continue
                positions[sid] = pos
                tmp = checkpoint.with_suffix(".tmp")
                tmp.write_text(json.dumps(positions))
                tmp.replace(checkpoint)
                if count:
                    print(port, sid[-8:], count, "events accepted", flush=True)
    finally:
        client.close()


def main():
    os.umask(0o077)
    token = dict(
        line.split("=", 1) for line in (ROOT / ".env").read_text().splitlines()
    )["INGEST"]
    retry = {}
    while True:
        files = sorted(SESSIONS.glob("*/*/*/rollout-*.jsonl"), reverse=True)
        for port, auth in ((4981, None), (4990, token)):
            if time.monotonic() < retry.get(port, 0):
                continue
            try:
                relay(port, auth, files)
                retry.pop(port, None)
            except (HTTPException, OSError) as exc:
                if port not in retry:
                    print(
                        port,
                        "retrying",
                        type(exc).__name__,
                        str(exc) if isinstance(exc, HTTPException) else "",
                        flush=True,
                    )
                retry[port] = time.monotonic() + 15
        time.sleep(2)


if __name__ == "__main__":
    main()
