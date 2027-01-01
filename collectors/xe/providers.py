"""Observe AI on loopback. Read native, public-facing events. Never send raw transcripts."""

import contextlib, datetime, http.client, json, os, re, sqlite3, subprocess, sys, time
from pathlib import Path
from codex_meter import request_data, prompt_record
from details import context, hook_details, protected_input, tool_input, tool_result
from tool_details import command_fields, output_fields, sensitive

from identity import ROOT, HOME, LABELS, enrich, failure

LEGACY = ROOT.parent / "data/observe.db"
STATE = ROOT / "providers.json"


def read_db(path):
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    return contextlib.closing(db)


def millis(s):
    return (
        int(datetime.datetime.fromisoformat(s).timestamp() * 1000)
        if isinstance(s, str)
        else int(s)
    )


def project(path):
    return re.sub(r"[^a-zA-Z0-9_.-]+", "-", Path(path or "local").name)[:80] or "local"


def envelope(provider, sid, slug, hook, ts, ref, fields, agent_id=None, **hints):
    p = {
        "source": provider,
        "source_id": str(ref),
        "session_id": sid,
        "hook_event_name": hook,
    }
    p.update({k: v for k, v in fields.items() if v is not None and v != ""})
    flags = {}
    if hook == "SessionEnd":
        flags["stopsSession"] = True
    if hook == "UserPromptSubmit":
        flags["clearsNotification"] = True
    title = LABELS.get(provider, provider) + " " + sid[-8:]
    if provider == "grok-bot":
        title = "Grok Bot · local tools only"
    meta = {"project": {"slug": slug or "local"}, "session": {"slug": title}}
    if provider == "codex":
        meta.pop("session")
    e = dict(
        agentClass=provider,
        agentId=agent_id or sid,
        sessionId=sid,
        timestamp=ts,
        hookName=hook,
        payload=p,
        _meta=meta,
    )
    if flags:
        e["flags"] = flags
    return enrich(e, **hints)


def hooks(state):
    grok = {
        p.stem
        for p in (HOME / ".grok/agent-host/projects").glob(
            "*/agent-transcripts/*/*.jsonl"
        )
    }
    with read_db(LEGACY) as db:
        sql = """SELECT e.id,e.session_id,e.hook_name,e.timestamp,e.agent_id,e.payload,
                 s.transcript_path,s.start_cwd,e.cwd,a.name,a.description,a.agent_type,a.agent_class,p.slug
                 FROM events e JOIN sessions s ON s.id=e.session_id JOIN agents a ON a.id=e.agent_id
                 LEFT JOIN projects p ON p.id=s.project_id WHERE e.id>? ORDER BY e.id"""
        for row in db.execute(sql, (state.get("last", 0),)):
            state["last"] = row["id"]
            sid, cls, hook = row["session_id"], row["agent_class"], row["hook_name"]
            if (
                cls == "codex"
                or sid in state.get("native", {})
                or hook == "PostToolBatch"
            ):
                continue
            if sid in grok or "/.grok/" in (row["transcript_path"] or ""):
                cls = "grok-agent-host"
            p = json.loads(row["payload"])
            fields = {
                k: p.get(k)
                for k in (
                    "tool_name",
                    "tool_use_id",
                    "duration_ms",
                    "model",
                    "permission_mode",
                    "effort",
                    "prompt_id",
                    "agent_type",
                    "notification_type",
                    "status",
                )
                if isinstance(p.get(k), (str, int, float))
            }
            if not fields.get("model"):
                fields["model"] = p.get("modelId")
            if hook in ("UserPromptSubmit", "pre_llm_call"):
                fields["prompt"] = p.get("prompt") or p.get("user_message")
            if hook in (
                "Stop",
                "SubagentStop",
                "StopFailure",
                "post_llm_call",
                "transform_llm_output",
            ):
                fields["last_assistant_message"] = (
                    p.get("last_assistant_message")
                    or p.get("assistant_response")
                    or p.get("response_text")
                )
            if hook == "Notification":
                fields["message"] = p.get("message")
            if cls == "grok-bot" and hook == "SessionStart":
                fields["message"] = (
                    "Grok Bot reports local tools and connection status only. Cloud conversations are unavailable."
                )
            if hook == "PostToolUseFailure":
                fields["error"] = (
                    failure(p.get("error"))
                    or failure(p.get("tool_response"))
                    or failure(p.get("stderr"))
                )
            if hook in ("PreToolUse", "PostToolUse", "PostToolUseFailure"):
                name = fields.get("tool_name")
                info = command_fields(name, p.get("tool_input"))
                if hook == "PreToolUse":
                    fields.update(info)
                else:
                    fields.update(
                        output_fields(
                            name,
                            p.get("tool_response", p.get("error")),
                            hidden=sensitive(info),
                        )
                    )
                fields["message"] = (
                    hook + " · " + str(fields.get("tool_name") or "Tool")
                )
            fields.update(hook_details(hook, p))
            slug = row["slug"] or project(row["start_cwd"])
            event = envelope(
                cls,
                sid,
                slug,
                hook,
                row["timestamp"],
                row["id"],
                fields,
                row["agent_id"],
                cwd=row["start_cwd"] or row["cwd"],
                path=row["transcript_path"],
                agent={
                    k: row[v]
                    for k, v in [
                        ("name", "name"),
                        ("description", "description"),
                        ("type", "agent_type"),
                    ]
                    if row[v]
                },
            )
            if row["cwd"]:
                event["cwd"] = row["cwd"]
            yield event


def migrate(events):
    cmd = (["flatpak-spawn", "--host"] if Path("/.flatpak-info").exists() else []) + [
        "podman",
        "exec",
        "-i",
        "observe-ai-review",
        "node",
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        Path(__file__).with_name("migrate.mjs").read_text(),
    ]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE) as proc:
        for e in events:
            proc.stdin.write(json.dumps(e).encode() + b"\n")
        proc.stdin.close()
        if proc.wait():
            raise RuntimeError("History transfer failed")


def save(state):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)


def getstate():
    return json.loads(STATE.read_text()) if STATE.exists() else {}


def parts_db(state):
    for cls in ["kilo", "opencode"]:
        for base in [
            HOME / ".local/share",
            HOME / ".var/app/com.visualstudio.code/data",
        ]:
            path = base / cls / (cls + ".db")
            if not path.is_file():
                continue
            key = str(path)
            with read_db(path) as db:
                if not {"session", "part", "message"}.issubset(
                    {
                        r[0]
                        for r in db.execute(
                            "select name from sqlite_master where type='table'"
                        )
                    }
                ):
                    continue
                after = state.get(key, 0)
                retry = [
                    ref for ref, x in state.get("pending", {}).items() if x[0] == key
                ]
                waiting = ",".join("?" for _ in retry) or "NULL"
                sql = f"""SELECT p.id,p.session_id,p.time_created,p.time_updated,p.data,m.data msg,s.directory,s.parent_id
                       FROM part p JOIN message m ON m.id=p.message_id JOIN session s ON s.id=p.session_id
                       WHERE (p.time_updated>=? OR p.id IN ({waiting})) AND json_extract(p.data,'$.type') IN ('text','tool','step-finish')
                       ORDER BY p.time_created,p.id"""
                for row in db.execute(sql, (after, *retry)):
                    state[key] = max(state.get(key, 0), row["time_updated"])
                    if (
                        row["time_updated"] == after
                        and row["id"] not in retry
                        and row["id"] in state.get(key + "-seen", [])
                    ):
                        continue
                    if row["time_updated"] > state.get(key + "-latest", 0):
                        state[key + "-latest"] = row["time_updated"]
                        state[key + "-seen"] = []
                    if (
                        row["time_updated"] == state[key + "-latest"]
                        and row["id"] not in state[key + "-seen"]
                    ):
                        state[key + "-seen"].append(row["id"])
                    d, m = json.loads(row["data"]), json.loads(row["msg"])
                    sid, ref, ts = row["session_id"], row["id"], row["time_created"]
                    common = dict(
                        model=m.get("modelID") or (m.get("model") or {}).get("modelID"),
                        provider=m.get("providerID")
                        or (m.get("model") or {}).get("providerID"),
                    )

                    def make(h, t, **extra):
                        return envelope(
                            cls,
                            sid,
                            project(row["directory"]),
                            h,
                            t,
                            ref,
                            {
                                **common,
                                "context": context(m)
                                | context(d.get("state", {}))
                                | context(d),
                                **extra,
                            },
                            cwd=row["directory"],
                            path=path,
                            parent=row["parent_id"],
                        )

                    if (
                        d["type"] == "text"
                        and not d.get("synthetic")
                        and not d.get("ignored")
                        and d.get("text")
                    ):
                        if m.get("role") == "user":
                            yield make("UserPromptSubmit", ts, prompt=d["text"])
                        elif m.get("role") == "assistant":
                            if not m.get("finish") and not m.get("time", {}).get(
                                "completed"
                            ):
                                state.setdefault("pending", {})[ref] = [key, ts]
                                continue
                            state.get("pending", {}).pop(ref, None)
                            yield make(
                                "Stop"
                                if m.get("finish") != "tool-calls"
                                else "AgentUpdate",
                                ts,
                                last_assistant_message=d["text"],
                            )
                    elif d["type"] == "tool":
                        status = d["state"]["status"]
                        timing = d["state"].get("time", {})
                        start = timing.get("start") or ts
                        names = dict(
                            tool_name=d["tool"], tool_use_id=d.get("callID") or ref
                        )
                        info = command_fields(d["tool"], d["state"].get("input"))
                        yield make(
                            "PreToolUse",
                            ts,
                            **names,
                            **info,
                            **tool_input(d["tool"], d["state"].get("input")),
                        )
                        if status in ("completed", "error"):
                            end = timing.get("end") or row["time_updated"]
                            yield make(
                                "PostToolUse"
                                if status == "completed"
                                else "PostToolUseFailure",
                                end,
                                duration_ms=max(0, end - start),
                                **names,
                                **output_fields(
                                    d["tool"], d["state"], hidden=sensitive(info)
                                ),
                                **tool_result(
                                    d["tool"],
                                    d["state"].get("output", d["state"].get("error")),
                                    sensitive(info)
                                    or protected_input(d["state"].get("input")),
                                ),
                            )
                    elif d["type"] == "step-finish":
                        usage = {
                            k: v
                            for k, v in (d.get("tokens") or {}).items()
                            if k in ("input", "output", "total") and type(v) == int
                        }
                        if isinstance((d.get("tokens") or {}).get("cache"), dict):
                            usage["cache"] = {
                                k: v
                                for k, v in d["tokens"]["cache"].items()
                                if k in ("read", "write") and type(v) == int
                            }
                        if usage:
                            yield make("AgentUsage", ts, usage=usage)


def json_rows(f, pos):
    if f.is_symlink() or not f.is_file() or not f.resolve().is_relative_to(HOME):
        return
    if f.stat().st_size < pos.get("offset", 0):
        pos.clear()
    with f.open("rb") as src:
        src.seek(pos.get("offset", 0))
        while True:
            ref = src.tell()
            line = src.readline()
            if not line.endswith(b"\n"):
                break
            pos["offset"] = src.tell()
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict) and record.get("timestamp"):
                yield ref, record


def usage_fields(usage):
    return {
        k: v
        for k, v in usage.items()
        if k
        in (
            "input_tokens",
            "output_tokens",
            "cached_input_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
            "total_tokens",
            "inputTokens",
            "outputTokens",
            "cacheReadTokens",
        )
        and type(v) == int
    }


def files(state):
    with read_db(LEGACY) as db:
        known = {r[0] for r in db.execute("select id from sessions")}
    native = state.setdefault("native", {})
    for cls, root, pattern in [
        ("copilot", ".copilot/session-state", "*/events.jsonl"),
        ("claude-code", ".claude/projects", "*/*.jsonl"),
        ("claude-local", ".claude-local/projects", "*/*.jsonl"),
        ("codex", ".codex/sessions", "*/*/*/rollout-*.jsonl"),
    ]:
        for f in (HOME / root).glob(pattern):
            sid = f.parent.name if cls == "copilot" else f.stem[-36:]
            if not re.fullmatch("[0-9a-f-]{36}", sid):
                continue
            if cls.startswith("claude") and sid not in native:
                if sid in known or time.time() - f.stat().st_mtime < 8:
                    continue
                native[sid] = cls
            pos = state.setdefault("files", {}).setdefault(str(f), {})
            if pos.get("offset") == f.stat().st_size:
                continue
            for ref, r in json_rows(f, pos):
                ts = millis(r["timestamp"])
                kind = r.get("type")

                def make(h, **extra):
                    source = m if cls.startswith("claude") else d
                    return envelope(
                        cls,
                        sid,
                        pos.get("project", "local"),
                        h,
                        ts,
                        ref,
                        {
                            "model": pos.get("model"),
                            "context": context(source),
                            **extra,
                        },
                        cwd=pos.get("cwd"),
                        path=f,
                    )

                if cls == "copilot":
                    d = r.get("data") or {}
                    if kind == "session.start":
                        pos["cwd"] = (d.get("context") or {}).get("cwd")
                        pos["project"] = project(pos["cwd"])
                        yield make("SessionStart")
                    if d.get("model"):
                        pos["model"] = d["model"]
                    follow = {
                        "permission.requested": "PermissionRequest",
                        "permission.completed": "PermissionDecision",
                        "session.model_change": "ModelChange",
                        "skill.invoked": "SkillInvoked",
                        "abort": "TurnAborted",
                    }
                    if kind in follow:
                        yield make(follow[kind])
                    if kind == "user.message" and d.get("content"):
                        yield make("UserPromptSubmit", prompt=d["content"])
                    if kind == "assistant.message" and d.get("content"):
                        yield make("Stop", last_assistant_message=d["content"])
                    if kind == "session.usage_record":
                        u = d.get("usage") or {}
                        yield make(
                            "AgentUsage", usage=usage_fields(u), model=u.get("model")
                        )
                    if kind == "tool.execution_start":
                        pos.setdefault("calls", {})[d["toolCallId"]] = [
                            d["toolName"],
                            ts,
                        ]
                        info = command_fields(d["toolName"], d.get("arguments"))
                        if sensitive(info) or protected_input(d.get("arguments")):
                            pos.setdefault("sensitive", {})[d["toolCallId"]] = True
                        yield make(
                            "PreToolUse",
                            tool_use_id=d["toolCallId"],
                            tool_name=d["toolName"],
                            **info,
                            **tool_input(d["toolName"], d.get("arguments")),
                        )
                    if kind == "tool.execution_complete":
                        name, start = pos.setdefault("calls", {}).pop(
                            d["toolCallId"], ["tool", ts]
                        )
                        hidden = pos.get("sensitive", {}).pop(d["toolCallId"], False)
                        yield make(
                            "PostToolUse" if d.get("success") else "PostToolUseFailure",
                            tool_name=name,
                            tool_use_id=d["toolCallId"],
                            duration_ms=max(0, ts - start),
                            **output_fields(
                                name, d.get("result") or d.get("error"), hidden=hidden
                            ),
                            **tool_result(
                                name, d.get("result") or d.get("error"), hidden
                            ),
                        )
                elif cls == "codex":
                    d = r.get("payload") or {}
                    if kind == "session_meta":
                        pos.update(cwd=d.get("cwd"), project=project(d.get("cwd")))
                    meter = request_data(r, pos)
                    if meter:
                        yield envelope(
                            cls,
                            sid,
                            pos.get("project", "local"),
                            "CodexRequest",
                            ts,
                            meter["request_key"],
                            meter,
                            cwd=pos.get("cwd"),
                            path=f,
                        )
                    prompt = prompt_record(r)
                    if prompt:
                        yield envelope(
                            cls,
                            sid,
                            pos.get("project", "local"),
                            "CodexInput",
                            ts,
                            ts,
                            dict(prompt=prompt),
                            cwd=pos.get("cwd"),
                            path=f,
                        )
                    if (
                        not pos.get("metered")
                        and kind == "event_msg"
                        and d.get("type") == "token_count"
                    ):
                        info = d.get("info") or {}
                        total = (info.get("total_token_usage") or {}).get(
                            "total_tokens"
                        )
                        if total and total != pos.get("total"):
                            pos["total"] = total
                            usage = usage_fields(info.get("last_token_usage") or {})
                            if usage:
                                yield make(
                                    "AgentUsage",
                                    usage=usage,
                                    context=context(
                                        info,
                                        (
                                            "last_token_usage",
                                            "total_token_usage",
                                            "model_context_window",
                                        ),
                                    ),
                                )
                else:
                    if (
                        kind not in ("user", "assistant")
                        or r.get("isMeta")
                        or r.get("isSidechain")
                        or r.get("sessionId") != sid
                    ):
                        continue
                    if r.get("cwd"):
                        pos.update(cwd=r["cwd"], project=project(r["cwd"]))
                    m = r.get("message") or {}
                    if not isinstance(m, dict):
                        continue
                    if m.get("model"):
                        pos["model"] = m["model"]
                    content = m.get("content") or []
                    if isinstance(content, str):
                        content = [dict(type="text", text=content)]
                    texts = []
                    for b in content:
                        if not isinstance(b, dict):
                            continue
                        if b.get("type") == "text" and b.get("text"):
                            texts.append(b["text"])
                        if b.get("type") == "tool_use":
                            pos.setdefault("calls", {})[b["id"]] = [b["name"], ts]
                            info = command_fields(b["name"], b.get("input"))
                            if sensitive(info) or protected_input(b.get("input")):
                                pos.setdefault("sensitive", {})[b["id"]] = True
                            yield make(
                                "PreToolUse",
                                tool_name=b["name"],
                                tool_use_id=b["id"],
                                **info,
                                **tool_input(b["name"], b.get("input")),
                            )
                        if b.get("type") == "tool_result":
                            rid = b.get("tool_use_id")
                            name, start = pos.setdefault("calls", {}).pop(
                                rid, ["tool", ts]
                            )
                            hidden = pos.get("sensitive", {}).pop(rid, False)
                            yield make(
                                "PostToolUseFailure"
                                if b.get("is_error")
                                else "PostToolUse",
                                tool_name=name,
                                tool_use_id=rid,
                                duration_ms=max(0, ts - start),
                                **output_fields(name, b.get("content"), hidden=hidden),
                                **tool_result(name, b.get("content"), hidden),
                            )
                    text = "\n".join(texts)
                    if (
                        kind == "user"
                        and text
                        and not text.lstrip().startswith(
                            (
                                "<system-reminder>",
                                "<local-command",
                                "<task-notification>",
                                "<command-name>",
                            )
                        )
                    ):
                        yield make("UserPromptSubmit", prompt=text)
                    if kind == "assistant" and text:
                        yield make(
                            "AgentUpdate"
                            if m.get("stop_reason") == "tool_use"
                            else "Stop",
                            last_assistant_message=text,
                            usage=usage_fields(m.get("usage") or {}),
                        )


def claude_usage(state):
    # Claude may write multiple content blocks for the same completion.
    for cls, folder in [
        ("claude-code", ".claude/projects"),
        ("claude-local", ".claude-local/projects"),
    ]:
        for f in (HOME / folder).glob("*/*.jsonl"):
            sid = f.stem
            if not re.fullmatch("[0-9a-f-]{36}", sid):
                continue
            pos = state.setdefault("metrics", {}).setdefault(sid, {})
            if pos.get("offset") == f.stat().st_size:
                continue
            if sid not in state.get("native", {}):
                with read_db(LEGACY) as db:
                    sess = db.execute(
                        "select p.slug,s.start_cwd from sessions s left join projects p on p.id=s.project_id where s.id=?",
                        (sid,),
                    ).fetchone()
                    if not sess:
                        continue
                    slug = sess["slug"] or project(sess["start_cwd"])
            else:
                slug = state["files"].get(str(f), {}).get("project", "local")
            for ref, r in json_rows(f, pos):
                if (
                    r.get("type") != "assistant"
                    or r.get("isSidechain")
                    or r.get("sessionId") != sid
                ):
                    continue
                msg = r.get("message") or {}
                if (
                    not isinstance(msg, dict)
                    or not msg.get("id")
                    or msg.get("id") == pos.get("prev")
                ):
                    continue
                u = usage_fields(msg.get("usage") or {})
                if not u or not msg.get("stop_reason"):
                    continue
                pos["prev"] = msg["id"]
                e = envelope(
                    cls,
                    sid,
                    slug,
                    "AgentUsage",
                    millis(r["timestamp"]),
                    ref,
                    dict(
                        usage=u,
                        model=msg.get("model"),
                        context=context(msg, ("stop_sequence", "service_tier")),
                    ),
                    cwd=r.get("cwd"),
                    path=f,
                )
                e["_meta"]["session"].pop("slug", None)
                yield e


def all_events(s):
    yield from hooks(s)
    yield from parts_db(s)
    yield from files(s)
    yield from claude_usage(s)


if __name__ == "__main__":
    os.umask(0o077)
    s = getstate()
    if "--history" in sys.argv:
        migrate(all_events(s))
        save(s)
    elif "--live" in sys.argv:
        token = dict(
            line.split("=", 1) for line in (ROOT / ".env").read_text().splitlines()
        )["INGEST"]
        while True:
            s = getstate()
            before = json.dumps(s)
            api = http.client.HTTPConnection("127.0.0.1", 4990, timeout=5)
            try:
                count = 0
                for e in all_events(s):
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
                        raise http.client.HTTPException(f"HTTP {res.status}")
                    count += 1
                if before != json.dumps(s):
                    save(s)
                if count:
                    print(count, "events delivered", flush=True)
            except (OSError, http.client.HTTPException, sqlite3.Error) as exc:
                print("Will retry", type(exc).__name__, flush=True)
                time.sleep(12)
            finally:
                api.close()
            time.sleep(3)
