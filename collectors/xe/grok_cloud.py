"""Read Grok Bot cloud agent transcripts via the installed, signed-in Grok CLI."""

from pathlib import Path
from tool_details import reviewing
from collections import Counter
import json
import os
import re
import subprocess
import sys
import time
import http.client

from providers import ROOT, envelope, migrate, millis
from details import compact, protected_input, HIDDEN
from tool_details import command_fields, output_fields, sensitive, arguments

CLI = Path.home() / ".grok/bin/grok"
STATE = ROOT / "grok-cloud.json"
FINAL = {"FINISHED", "FAILED", "ERROR", "EXPIRED", "KILLED", "ARCHIVED", "CANCELLED"}
ROLE = {"MESSAGE_TYPE_HUMAN", "MESSAGE_TYPE_AI"}


def cloud(*args):
    # Only read commands. Keep CLI output in memory, including on failure.
    p = subprocess.run(
        [str(CLI), "cloud", *args, "--format", "json"],
        capture_output=True,
        stdin=subprocess.DEVNULL,
        timeout=75,
    )
    if p.returncode:
        raise RuntimeError("Grok cloud read failed")
    return p.stdout


def agents():
    rows = [
        json.loads(line)
        for line in cloud("list", "--status", "all", "--limit", "100").splitlines()
        if line.strip()
    ]
    return [
        a
        for a in rows
        if a.get("source") == "GROK_BOT"
        and re.fullmatch("bc-[a-z0-9-]+", a.get("bcId", ""))
    ]


def stamp(value, fallback):
    try:
        return int(value) if str(value).isdigit() else millis(value)
    except (TypeError, ValueError, OverflowError):
        return fallback


def param_data(call):
    details = call.get("toolCall") or {}
    raw = arguments(call.get("rawArgs") or details.get("rawArgs"))
    params = {k: v for k, v in details.items() if k.endswith("Params")}
    structured = next(iter(params.values())) if len(params) == 1 else params
    if not isinstance(structured, dict):
        structured = {"parameters": structured}
    return {**structured, **raw}


def restricted(value):
    if isinstance(value, list):
        return any(restricted(x) for x in value)
    if not isinstance(value, dict):
        return False
    return (
        protected_input(value)
        or protected_input({"path": value.get("relativeWorkspacePath")})
        or any(restricted(v) for v in value.values())
    )


def transcript(agent, conversation):
    sid = agent["bcId"]
    if agent.get("source") != "GROK_BOT" or not re.fullmatch("bc-[a-z0-9-]+", sid):
        raise ValueError("Unexpected cloud source")
    begin = int(agent["createdAtMs"])
    terminal = (
        agent["status"] in FINAL or agent.get("isArchived") or agent.get("isKilled")
    )
    cwd = next(
        (
            args["cwd"]
            for b in conversation
            for call in b.get("toolResults") or []
            if isinstance((args := param_data(call)), dict)
            and str(args.get("cwd")).startswith("/")
        ),
        None,
    )

    def emit(hook, ts, ref, **fields):
        item = envelope(
            "grok-bot",
            sid,
            "grok-bot",
            hook,
            ts,
            ref,
            {"channel": "cloud", "model": agent.get("modelName"), **fields},
            cwd=cwd,
            path="grok://cloud/" + sid,
            origin="first tool cwd",
        )
        item["_meta"]["session"]["slug"] = "Grok Bot · cloud · " + sid[-8:]
        return item

    yield emit("SessionStart", begin, "start", message="Grok Bot cloud agent started")
    previous = begin
    for i, b in enumerate(conversation):
        role = b.get("type")
        if role not in ROLE or b.get("isSimulatedMsg") or "thinking" in b:
            continue
        ref = b.get("bubbleId") or str(i)
        ts = stamp(b.get("createdAt"), previous)
        text = b.get("text")
        if (
            isinstance(text, str)
            and text.strip()
            and not text.lstrip().startswith(
                ("<system-reminder>", "<think>", "<analysis>")
            )
        ):
            if role == "MESSAGE_TYPE_HUMAN":
                yield emit("UserPromptSubmit", ts, ref, prompt=compact(text))
            else:
                # Grok marks finished steps with a duration. Keep intermediate
                # public messages under Updates, separate from completed replies.
                done = b.get("stepDurationMs") is not None or (
                    terminal and i == len(conversation) - 1
                )
                yield emit(
                    "Stop" if done else "AgentUpdate",
                    ts,
                    ref,
                    last_assistant_message=compact(text),
                    duration_ms=b.get("stepDurationMs"),
                )
            previous = ts
        if role != "MESSAGE_TYPE_AI":
            continue
        for j, call in enumerate(b.get("toolResults") or []):
            name = call.get("toolName") or "tool"
            cid = call.get("toolCallId") or f"{ref}-{j}"
            start = stamp(call.get("startedAtMs"), ts)
            end = stamp(call.get("completedAtMs"), start)
            attrs = {"tool_name": name, "tool_use_id": cid}
            args = param_data(call)
            cmd = (
                command_fields("bash", args)
                if name in ("run_terminal_cmd", "run_command", "bash")
                else {}
            )
            hidden = not reviewing.get() and (restricted(args) or sensitive(cmd))
            info = {"input": HIDDEN if hidden else compact(args)} if args else {}
            yield emit("PreToolUse", start, cid, **attrs, **info, **cmd)
            result = call.get("result") or {}
            if not result and not call.get("completedAtMs") and not call.get("error"):
                continue
            body = (
                {k: v for k, v in result.items() if k != "tool"}
                if isinstance(result, dict)
                else {"output": result}
            )
            if call.get("error"):
                body["error"] = call["error"]
            hidden = not reviewing.get() and (hidden or restricted(body))
            inner = next(iter(body.values())) if len(body) == 1 else body
            out = output_fields("bash", inner, hidden=hidden) if cmd and body else {}
            fields = {"result": HIDDEN if hidden else compact(body)} if body else {}
            if call.get("startedAtMs") and call.get("completedAtMs") and end >= start:
                fields["duration_ms"] = end - start
            failed = bool(
                body.get("error") or result.get("isError")
                if isinstance(result, dict)
                else False
            )
            yield emit(
                "PostToolUseFailure" if failed else "PostToolUse",
                end,
                cid,
                **attrs,
                **fields,
                **out,
            )
            previous = max(previous, end)
    if terminal:
        meta = {
            k: agent[k]
            for k in ("status", "linesAdded", "linesRemoved", "filesChanged")
            if k in agent
        }
        yield emit(
            "SessionEnd",
            int(agent["updatedAtMs"]),
            "end",
            context=meta,
            message="Grok Bot cloud agent finished",
        )


def post(events):
    token = dict(
        line.split("=", 1) for line in (ROOT / ".env").read_text().splitlines()
    )["INGEST"]
    api = http.client.HTTPConnection("127.0.0.1", 4990, timeout=10)
    try:
        for e in events:
            api.request(
                "POST",
                "/api/events",
                json.dumps(e).encode(),
                {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer " + token,
                },
            )
            res = api.getresponse()
            res.read()
            if res.status != 201:
                raise RuntimeError("Observe AI intake unavailable")
    finally:
        api.close()


def sync(history=False):
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    rows = agents()
    imported = 0
    errors = 0
    for a in rows:
        sid = a["bcId"]
        generation = [a["updatedAtMs"], a["status"]]
        if state.get(sid) == generation and a["status"] in FINAL:
            continue
        try:
            conversation = json.loads(cloud("transcript", sid))["conversation"]
            if not conversation:
                raise ValueError("Empty transcript")
            events = list(transcript(a, conversation))
            if history:
                migrate(events)
            else:
                post(events)
            state[sid] = generation
            tmp = STATE.with_suffix(".tmp")
            tmp.write_text(json.dumps(state))
            tmp.replace(STATE)
            imported += 1
            print(
                "Cloud agent",
                sid[-8:],
                dict(Counter(e["hookName"] for e in events)),
                flush=True,
            )
        except (
            OSError,
            RuntimeError,
            ValueError,
            KeyError,
            TypeError,
            AttributeError,
            subprocess.TimeoutExpired,
            http.client.HTTPException,
        ) as exc:
            errors += 1
            print("Retry cloud agent", sid[-8:], type(exc).__name__, flush=True)
    print(
        "Grok Bot cloud",
        len(rows),
        "available",
        imported,
        "refreshed",
        errors,
        "failed",
        flush=True,
    )
    if errors:
        raise RuntimeError("Cloud sync incomplete")


if __name__ == "__main__":
    os.umask(0o077)
    if "--live" not in sys.argv:
        sync("--history" in sys.argv)
    else:
        while True:
            try:
                sync()
            except (
                RuntimeError,
                OSError,
                ValueError,
                subprocess.TimeoutExpired,
            ) as exc:
                print("Retry cloud sync", type(exc).__name__, flush=True)
            time.sleep(300)
