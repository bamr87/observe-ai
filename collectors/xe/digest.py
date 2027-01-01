#!/usr/bin/env python3
"""Review the agents-observe stream with the local model.

qwen3-8b-cc is the processor. Each batch of completed events is sent to it,
and its JSON is what gets stored: tool, file read, file write, command,
failure, prompt, and the session summary. The page on 127.0.0.1:4982 and
the Prometheus text are that result. A duplicate PreToolUse is not sent
again; the completion event is the one the model reviews.
"""

from __future__ import annotations

import http.client
import json
import re
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

HOME = Path.home()
OBSERVE_DB = None  # set by the private Podman volume reader
DIGEST_DB = HOME / ".local/share/agents-observe/digest-4990.db"
BIND = "127.0.0.1"
PORT = 4982
OLLAMA = "http://127.0.0.1:11434"
MODEL = "qwen3-8b-cc"
BATCH = 5
WORK_HOOKS = (
    "PostToolUse",
    "PostToolUseFailure",
    "UserPromptSubmit",
    "Stop",
    "StopFailure",
    "SessionStart",
    "SessionEnd",
    "SubagentStart",
    "SubagentStop",
)
KINDS = {"tool", "file_read", "file_write", "command", "error", "prompt", "note"}
SECRET = re.compile(
    r"(sk-ant-[A-Za-z0-9_\-]+|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|Bearer\s+\S+|xai-[A-Za-z0-9]+)",
    re.IGNORECASE,
)

LOCK = threading.Lock()


def clip(text: str, limit: int) -> str:
    text = SECRET.sub("[redacted]", " ".join(text.split()))
    if len(text) <= limit:
        return text
    return text[: limit - 1] + "…"


def connect_digest() -> sqlite3.Connection:
    DIGEST_DB.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DIGEST_DB, check_same_thread=False)
    db.row_factory = sqlite3.Row
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          slug TEXT,
          source TEXT,
          cwd TEXT,
          started_ms INTEGER,
          updated_ms INTEGER,
          event_count INTEGER DEFAULT 0,
          summary TEXT,
          summary_kind TEXT
        );
        CREATE TABLE IF NOT EXISTS facts (
          id INTEGER PRIMARY KEY,
          session_id TEXT,
          event_id INTEGER,
          ts INTEGER,
          kind TEXT,
          name TEXT,
          detail TEXT,
          UNIQUE (event_id, kind, name)
        );
        CREATE TABLE IF NOT EXISTS processed (
          event_id INTEGER PRIMARY KEY
        );
        """
    )
    return db


def use_model_processor(db: sqlite3.Connection) -> None:
    """Drop a digest that was built by the rule classifier so the model reviews the stream."""
    row = db.execute("SELECT v FROM meta WHERE k='processor'").fetchone()
    if row and row["v"] == MODEL:
        return
    db.execute("DELETE FROM facts")
    db.execute("DELETE FROM sessions")
    db.execute("DELETE FROM processed")
    db.execute("DELETE FROM meta")
    db.execute("INSERT INTO meta (k, v) VALUES ('processor', ?)", (MODEL,))
    db.commit()


def cursor(db: sqlite3.Connection) -> int:
    row = db.execute("SELECT v FROM meta WHERE k='event_id'").fetchone()
    return int(row["v"]) if row else 0


def set_cursor(db: sqlite3.Connection, event_id: int) -> None:
    db.execute(
        "INSERT INTO meta (k, v) VALUES ('event_id', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
        (str(event_id),),
    )


def tool_input(payload: dict) -> dict:
    raw = payload.get("input") or payload.get("tool_input")
    if not isinstance(raw, dict):
        raw = payload.get("toolInput")
    return raw if isinstance(raw, dict) else {}


def tool_name(payload: dict) -> str:
    name = payload.get("tool_name") or payload.get("toolName") or ""
    return name if isinstance(name, str) else ""


def source_of(agent_class: str | None, payload: dict) -> str:
    if agent_class == "grok-bot":
        return "grok-bot"
    if "hookEventName" in payload or "toolName" in payload:
        return "grok"
    return agent_class or "unknown"


def observe_rows(sql: str, args: tuple = ()) -> list[sqlite3.Row]:
    src = sqlite3.connect(f"file:{OBSERVE_DB}?mode=ro", uri=True)
    src.execute("PRAGMA query_only=ON")
    src.row_factory = sqlite3.Row
    try:
        return src.execute(sql, args).fetchall()
    finally:
        src.close()


def event_card(row: sqlite3.Row, payload: dict) -> str:
    """A short, secret-scrubbed view of one event. The model does the classification."""
    info = dict(tool_input(payload))
    if payload.get("command_text"):
        info["command"] = payload["command_text"]
    lines = [f"id={row['id']} hook={row['hook_name']} tool={tool_name(payload) or '-'}"]
    for key in (
        "command",
        "file_path",
        "target_file",
        "path",
        "target",
        "description",
        "query",
        "pattern",
    ):
        value = info.get(key)
        if isinstance(value, str) and value.strip():
            lines.append(f"{key}: {clip(value, 220)}")
    if any(k in info for k in ("new_string", "content", "contents")):
        lines.append("change: file contents were written")
    prompt = payload.get("prompt")
    if isinstance(prompt, str) and prompt.strip():
        lines.append("prompt: " + clip(prompt, 220))
    err = payload.get("error")
    if isinstance(err, str) and err.strip():
        lines.append("error: " + clip(err, 220))
    return "\n".join(lines)


def parse_model_json(text: str) -> dict | None:
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()
    text = re.sub(r"^```(?:json)?", "", text).strip()
    text = re.sub(r"```$", "", text).strip()
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def ask_model(session_summary: str, cards: str, event_ids=()) -> dict | None:
    prompt = (
        "You are the processor for a local agent-observation stream. "
        "Read the events and reply with one JSON object only, no markdown.\n"
        'Schema: {"summary":"one or two sentences covering the whole session so far",'
        '"facts":[{"event_id":0,"kind":"tool|file_read|file_write|command|error|prompt|note",'
        '"name":"short name","detail":"one short line"}]}\n'
        "Use only the event ids below. Do not invent files, commands, or outcomes. "
        "For a file whose contents changed, include a fact with kind file_write and name set to that file path, "
        "as well as the tool fact. A file that was only read is kind file_read with the path as name. "
        "A shell command is kind command. A failed call is kind error. The user's request is kind prompt.\n"
        f"Session so far: {session_summary or 'none yet'}\n"
        f"Events:\n{cards}\n"
    )
    body = json.dumps(
        {
            "model": MODEL,
            "prompt": prompt,
            "stream": False,
            "think": False,
            "options": {"num_predict": 500, "temperature": 0.1, "num_ctx": 4096},
        }
    ).encode()
    req = urllib.request.Request(
        OLLAMA + "/api/generate",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-Observe-Digest-Events": ",".join(map(str, event_ids)),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            text = json.loads(resp.read()).get("response") or ""
    except (
        OSError,
        urllib.error.URLError,
        TimeoutError,
        json.JSONDecodeError,
        ValueError,
    ):
        return None
    return parse_model_json(text)


def mark_duplicates(db: sqlite3.Connection) -> None:
    """PreToolUse repeats the call that PostToolUse completes. Record those as seen."""
    done = {row["event_id"] for row in db.execute("SELECT event_id FROM processed")}
    holders = ",".join("?" for _ in WORK_HOOKS)
    rows = observe_rows(
        f"SELECT id, hook_name FROM events WHERE hook_name NOT IN ({holders})",
        WORK_HOOKS,
    )
    fresh = [(row["id"],) for row in rows if row["id"] not in done]
    if fresh:
        db.executemany("INSERT OR IGNORE INTO processed (event_id) VALUES (?)", fresh)


def next_batch(db: sqlite3.Connection) -> list[sqlite3.Row]:
    done = {row["event_id"] for row in db.execute("SELECT event_id FROM processed")}
    holders = ",".join("?" for _ in WORK_HOOKS)
    # Select pending IDs first. A tail-only LIMIT silently strands every older batch.
    candidates = observe_rows(
        f"SELECT id,session_id FROM events WHERE hook_name IN ({holders}) ORDER BY id DESC",
        WORK_HOOKS,
    )
    ids = []
    for row in candidates:
        if row["id"] in done:
            continue
        if not ids:
            sid = row["session_id"]
        if row["session_id"] == sid:
            ids.append(row["id"])
            if len(ids) == BATCH:
                break
    if not ids:
        return []
    slots = ",".join("?" for _ in ids)
    return observe_rows(
        f"""
        SELECT e.id, e.session_id, e.hook_name, e.timestamp, e.cwd, e.payload,
               a.agent_class, s.slug
        FROM events e
        LEFT JOIN agents a ON a.id = e.agent_id
        LEFT JOIN sessions s ON s.id = e.session_id
        WHERE e.id IN ({slots})
        ORDER BY e.id
        """,
        tuple(ids),
    )


def store_batch(db: sqlite3.Connection, rows: list[sqlite3.Row], parsed: dict) -> None:
    allowed = {row["id"] for row in rows}
    by_id = {row["id"]: row for row in rows}
    session_id = rows[0]["session_id"]
    first = rows[0]
    payload = json.loads(first["payload"])
    db.execute(
        """
        INSERT INTO sessions (id, slug, source, cwd, started_ms, updated_ms, event_count, summary, summary_kind)
        VALUES (?, ?, ?, ?, ?, ?, 0, '', 'model')
        ON CONFLICT(id) DO UPDATE SET
          slug=COALESCE(excluded.slug, sessions.slug),
          source=excluded.source,
          cwd=COALESCE(excluded.cwd, sessions.cwd),
          updated_ms=MAX(sessions.updated_ms, excluded.updated_ms)
        """,
        (
            session_id,
            first["slug"],
            source_of(first["agent_class"], payload),
            first["cwd"],
            first["timestamp"],
            rows[-1]["timestamp"],
        ),
    )
    kept = 0
    for fact in parsed.get("facts") or []:
        if not isinstance(fact, dict):
            continue
        event_id = fact.get("event_id")
        kind = fact.get("kind")
        if event_id not in allowed or kind not in KINDS:
            continue
        name = clip(str(fact.get("name") or kind), 120)
        detail = clip(str(fact.get("detail") or ""), 240)
        db.execute(
            "INSERT OR IGNORE INTO facts (session_id, event_id, ts, kind, name, detail) VALUES (?, ?, ?, ?, ?, ?)",
            (session_id, event_id, by_id[event_id]["timestamp"], kind, name, detail),
        )
        kept += 1
    summary = parsed.get("summary")
    if isinstance(summary, str) and summary.strip():
        db.execute(
            "UPDATE sessions SET summary=?, summary_kind='model' WHERE id=?",
            (clip(summary, 500), session_id),
        )
    covered = {
        row["event_id"]
        for row in db.execute(
            "SELECT DISTINCT event_id FROM facts WHERE session_id=?", (session_id,)
        )
    }
    for row in rows:
        db.execute(
            "INSERT OR IGNORE INTO processed (event_id) VALUES (?)", (row["id"],)
        )
        if row["id"] not in covered:
            db.execute(
                "INSERT OR IGNORE INTO facts (session_id, event_id, ts, kind, name, detail) VALUES (?, ?, ?, 'note', 'reviewed', '')",
                (session_id, row["id"], row["timestamp"]),
            )
    db.execute(
        "UPDATE sessions SET event_count=(SELECT COUNT(DISTINCT event_id) FROM facts WHERE session_id=?) WHERE id=?",
        (session_id, session_id),
    )


def process_one_batch(db: sqlite3.Connection) -> bool:
    mark_duplicates(db)
    rows = next_batch(db)
    if not rows:
        db.commit()
        return False
    prior = db.execute(
        "SELECT summary FROM sessions WHERE id=?", (rows[0]["session_id"],)
    ).fetchone()
    cards = "\n\n".join(event_card(row, json.loads(row["payload"])) for row in rows)
    parsed = ask_model(
        prior["summary"] if prior else "", cards, [r["id"] for r in rows]
    )
    if not parsed:
        db.commit()
        return False
    store_batch(db, rows, parsed)
    db.execute(
        "INSERT INTO meta (k, v) VALUES ('batches', '1') ON CONFLICT(k) DO UPDATE SET v=CAST(CAST(v AS INTEGER)+1 AS TEXT)"
    )
    db.commit()
    print(f"reviewed {len(rows)} events in {rows[0]['session_id'][:8]}", flush=True)
    return True


def refresh_pending(db: sqlite3.Connection) -> None:
    done = {row["event_id"] for row in db.execute("SELECT event_id FROM processed")}
    holders = ",".join("?" for _ in WORK_HOOKS)
    rows = observe_rows(
        f"SELECT id FROM events WHERE hook_name IN ({holders})", WORK_HOOKS
    )
    pending = sum(1 for row in rows if row["id"] not in done)
    db.execute(
        "INSERT INTO meta (k, v) VALUES ('pending', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
        (str(pending),),
    )
    db.commit()


def loop(db: sqlite3.Connection) -> None:
    while True:
        try:
            with LOCK:
                mark_duplicates(db)
                rows = next_batch(db)
                prior = ""
                cards = ""
                if rows:
                    found = db.execute(
                        "SELECT summary FROM sessions WHERE id=?",
                        (rows[0]["session_id"],),
                    ).fetchone()
                    prior = found["summary"] if found and found["summary"] else ""
                    cards = "\n\n".join(
                        event_card(row, json.loads(row["payload"])) for row in rows
                    )
                db.commit()
            if not rows:
                with LOCK:
                    refresh_pending(db)
                time.sleep(2)
                continue
            parsed = ask_model(prior, cards, [r["id"] for r in rows])
            with LOCK:
                if parsed:
                    store_batch(db, rows, parsed)
                    db.execute(
                        "INSERT INTO meta (k, v) VALUES ('batches', '1') ON CONFLICT(k) DO UPDATE SET v=CAST(CAST(v AS INTEGER)+1 AS TEXT)"
                    )
                    db.commit()
                    print(
                        f"reviewed {len(rows)} events in {rows[0]['session_id'][:8]}",
                        flush=True,
                    )
                refresh_pending(db)
            if not parsed:
                time.sleep(3)
        except sqlite3.Error:
            time.sleep(2)


def overview(db: sqlite3.Connection) -> dict:
    sessions = []
    for row in db.execute("SELECT * FROM sessions ORDER BY updated_ms DESC"):
        tools = Counter()
        counts = Counter()
        for fact in db.execute(
            "SELECT kind, name FROM facts WHERE session_id=?", (row["id"],)
        ):
            counts[fact["kind"]] += 1
            if fact["kind"] == "tool":
                tools[fact["name"]] += 1
        sessions.append(
            {
                "id": row["id"],
                "slug": row["slug"] or row["id"][:8],
                "source": row["source"],
                "cwd": row["cwd"],
                "updated_ms": row["updated_ms"],
                "events": row["event_count"],
                "summary": row["summary"],
                "summary_kind": row["summary_kind"],
                "tools": tools.most_common(8),
                "writes": counts["file_write"],
                "reads": counts["file_read"],
                "commands": counts["command"],
                "errors": counts["error"],
            }
        )
    totals = Counter()
    by_source = Counter()
    for row in sessions:
        by_source[row["source"]] += row["events"]
        totals["writes"] += row["writes"]
        totals["reads"] += row["reads"]
        totals["commands"] += row["commands"]
        totals["errors"] += row["errors"]
    tool_totals = db.execute(
        "SELECT name, COUNT(*) n FROM facts WHERE kind='tool' GROUP BY name ORDER BY n DESC LIMIT 12"
    ).fetchall()
    pending = db.execute("SELECT v FROM meta WHERE k='pending'").fetchone()
    return {
        "sessions": sessions,
        "sources": by_source.most_common(),
        "tools": [(row["name"], row["n"]) for row in tool_totals],
        "totals": dict(totals),
        "pending": int(pending["v"]) if pending else 0,
    }


def session_detail(db: sqlite3.Connection, session_id: str) -> dict | None:
    row = db.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
    if row is None:
        return None

    def grouped(kind: str, limit: int) -> list[dict]:
        return [
            {"name": fact["name"], "detail": fact["detail"], "n": fact["n"]}
            for fact in db.execute(
                """
                SELECT name, detail, COUNT(*) n FROM facts
                WHERE session_id=? AND kind=?
                GROUP BY name, detail ORDER BY n DESC, MAX(ts) DESC LIMIT ?
                """,
                (session_id, kind, limit),
            )
        ]

    return {
        "id": row["id"],
        "slug": row["slug"],
        "source": row["source"],
        "cwd": row["cwd"],
        "summary": row["summary"],
        "summary_kind": row["summary_kind"],
        "events": row["event_count"],
        "tools": grouped("tool", 20),
        "writes": grouped("file_write", 30),
        "reads": grouped("file_read", 30),
        "commands": grouped("command", 20),
        "errors": grouped("error", 10),
    }


def metrics(db: sqlite3.Connection) -> str:
    lines = [
        "# HELP observe_digest_events_total Events reviewed, by source.",
        "# TYPE observe_digest_events_total counter",
    ]
    for row in db.execute(
        "SELECT source, SUM(event_count) n FROM sessions GROUP BY source"
    ):
        lines.append(
            f'observe_digest_events_total{{source="{row["source"]}"}} {row["n"]}'
        )
    lines += [
        "# HELP observe_digest_facts_total Classified facts.",
        "# TYPE observe_digest_facts_total counter",
    ]
    for row in db.execute("SELECT kind, COUNT(*) n FROM facts GROUP BY kind"):
        lines.append(f'observe_digest_facts_total{{kind="{row["kind"]}"}} {row["n"]}')
    lines.append("# HELP observe_digest_sessions Sessions consolidated.")
    lines.append("# TYPE observe_digest_sessions gauge")
    n = db.execute("SELECT COUNT(*) n FROM sessions").fetchone()["n"]
    lines.append(f"observe_digest_sessions {n}")
    pending = db.execute("SELECT v FROM meta WHERE k='pending'").fetchone()
    batches = db.execute("SELECT v FROM meta WHERE k='batches'").fetchone()
    lines.append(
        "# HELP observe_digest_pending Work events the model has not reviewed yet."
    )
    lines.append("# TYPE observe_digest_pending gauge")
    lines.append(f"observe_digest_pending {int(pending['v']) if pending else 0}")
    lines.append(
        "# HELP observe_digest_model_batches Batches qwen3-8b-cc has reviewed."
    )
    lines.append("# TYPE observe_digest_model_batches counter")
    lines.append(f"observe_digest_model_batches {int(batches['v']) if batches else 0}")
    return "\n".join(lines) + "\n"


PAGE = """<!doctype html>
<meta charset="utf-8">
<title>Session digest</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.4 ui-sans-serif, system-ui, sans-serif; background: #121418; color: #e6e6e6; }
  header { padding: 16px 20px 8px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  a { color: #8ab4ff; }
  .muted { color: #9aa0a6; }
  main { display: grid; grid-template-columns: 280px 1fr; gap: 16px; padding: 8px 20px 24px; }
  .card { background: #1c2028; border-radius: 8px; padding: 12px; }
  button.row { display: block; width: 100%; text-align: left; background: transparent; color: inherit; border: 0; border-bottom: 1px solid #2a303a; padding: 8px 4px; cursor: pointer; }
  button.row.on { background: #262c38; }
  .bar { display: flex; align-items: center; gap: 8px; margin: 4px 0; }
  .bar i { display: block; height: 8px; background: #6ea8fe; border-radius: 4px; }
  .bar.write i { background: #7dcea0; }
  ul { margin: 6px 0; padding-left: 18px; }
  li { margin: 2px 0; word-break: break-all; }
  svg { width: 100%; height: 220px; background: #161a20; border-radius: 8px; }
</style>
<header>
  <h1>Session digest</h1>
  <div class="muted">qwen3-8b-cc reviews each completed event and writes the summary. <a href="http://127.0.0.1:4990">Raw dashboard</a> · <a href="/metrics">metrics</a></div>
  <div id="totals" class="muted"></div>
</header>
<main>
  <section id="list" class="card"></section>
  <section id="detail" class="card">Select a session.</section>
</main>
<script>
const $ = (id) => document.getElementById(id);
let selected = null;
// Never interpolate event or model text into HTML without escaping it.
function safeText(k,v) {
  return typeof v==='string' ? v.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;') : v;
}
async function read(path) {
  const r = await fetch(path);
  if(r.status===401) location.reload();
  return JSON.parse(await r.text(),safeText);
}
function bars(pairs, cls) {
  const max = Math.max(1, ...pairs.map(p => p[1]));
  return pairs.map(([name, n]) => `<div class="bar ${cls||''}"><i style="width:${Math.round(100*n/max)}%"></i><span>${name} <span class="muted">${n}</span></span></div>`).join('');
}
function graph(tools) {
  const w = 640, h = 220, cx = 90, cy = h/2;
  let svg = `<svg viewBox="0 0 ${w} ${h}">`;
  svg += `<circle cx="${cx}" cy="${cy}" r="28" fill="#3d5a80"/><text x="${cx}" y="${cy+4}" text-anchor="middle" fill="#fff" font-size="11">session</text>`;
  tools.slice(0, 8).forEach((t, i) => {
    const y = 24 + i * 24;
    svg += `<line x1="${cx+28}" y1="${cy}" x2="220" y2="${y}" stroke="#6ea8fe" stroke-width="${1+Math.min(t[1],8)}"/>`;
    svg += `<text x="228" y="${y+4}" fill="#e6e6e6" font-size="12">${t[0]} ${t[1]}</text>`;
  });
  return svg + '</svg>';
}
async function show(id) {
  selected = id;
  const d = await read('/api/sessions/' + encodeURIComponent(id));
  const tools = d.tools.map(t => [t.name, t.n]);
  $('detail').innerHTML = `
    <div class="muted">${d.source} · ${d.events} events · ${d.summary_kind === 'model' ? 'model summary' : 'counted summary'}</div>
    <p>${d.summary || ''}</p>
    ${graph(tools)}
    <h3>Tools</h3>${bars(tools)}
    <h3>Files written</h3><ul>${d.writes.map(f => `<li>${f.name} <span class="muted">${f.n}</span></li>`).join('') || '<li class="muted">none</li>'}</ul>
    <h3>Commands</h3><ul>${d.commands.map(f => `<li><span class="muted">${f.name}</span> ${f.detail}</li>`).join('') || '<li class="muted">none</li>'}</ul>
    <h3>Failures</h3><ul>${d.errors.map(f => `<li>${f.name}: ${f.detail}</li>`).join('') || '<li class="muted">none</li>'}</ul>
    <h3>Files read</h3><ul>${d.reads.slice(0,12).map(f => `<li>${f.name}</li>`).join('') || '<li class="muted">none</li>'}</ul>`;
}
async function refresh() {
  const data = await read('/api/overview');
  const t = data.totals;
  $('totals').textContent = `${data.sessions.length} sessions · ${data.sources.map(s => s[0]+' '+s[1]).join(' · ')} · ${t.writes||0} writes · ${t.reads||0} reads · ${t.commands||0} commands · ${t.errors||0} failures · ${data.pending||0} waiting on qwen3-8b-cc`;
  $('list').innerHTML = data.sessions.map(s => `<button class="row ${s.id===selected?'on':''}" data-id="${s.id}"><b>${s.slug}</b><div class="muted">${s.source} · ${s.events} events · ${s.writes} writes</div></button>`).join('');
  $('list').querySelectorAll('button').forEach(b => b.onclick = () => show(b.dataset.id));
  if (!selected && data.sessions[0]) show(data.sessions[0].id);
}
refresh();
setInterval(refresh, 3000);
</script>
"""


class Handler(BaseHTTPRequestHandler):
    db: sqlite3.Connection

    def log_message(self, fmt: str, *args) -> None:
        return

    def send(self, code: int, body: bytes, content_type: str) -> None:
        self.send_response(code)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        # Only the default tenant may see summaries of the default store.
        api = http.client.HTTPConnection("127.0.0.1", 4990, timeout=3)
        try:
            api.request(
                "GET",
                "/api/auth/me",
                headers={"Cookie": self.headers.get("Cookie", "")},
            )
            res = api.getresponse()
            if res.status != 200:
                return False
            who = json.load(res)
            return (who.get("tenant") or {}).get("id") == "default" and "read" in who[
                "permissions"
            ]
        except (OSError, ValueError, http.client.HTTPException):
            return False
        finally:
            api.close()

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path not in ("/metrics", "/health") and not self.authorized():
            self.send(
                401,
                b'<a href="http://127.0.0.1:4990/">Sign in to Observe AI</a>',
                "text/html",
            )
            return
        with LOCK:
            if path == "/":
                self.send(200, PAGE.encode(), "text/html; charset=utf-8")
            elif path == "/metrics":
                self.send(200, metrics(self.db).encode(), "text/plain; version=0.0.4")
            elif path == "/api/overview":
                self.send(
                    200, json.dumps(overview(self.db)).encode(), "application/json"
                )
            elif path.startswith("/api/sessions/"):
                detail = session_detail(self.db, unquote(path[len("/api/sessions/") :]))
                if detail is None:
                    self.send(404, b'{"error":"not found"}', "application/json")
                else:
                    self.send(200, json.dumps(detail).encode(), "application/json")
            elif path == "/health":
                self.send(200, b'{"ok":true}', "application/json")
            else:
                self.send(404, b"not found", "text/plain")


def main() -> None:
    global OBSERVE_DB
    OBSERVE_DB = Path(sys.argv[1]) / "tenants/default/observe.db"
    db = connect_digest()
    with LOCK:
        use_model_processor(db)
    threading.Thread(target=loop, args=(db,), daemon=True).start()
    Handler.db = db
    server = ThreadingHTTPServer((BIND, PORT), Handler)
    server.serve_forever()


if __name__ == "__main__":
    if len(sys.argv) == 1:
        volume = subprocess.check_output(
            [
                "podman",
                "volume",
                "inspect",
                "observe-ai-review-data",
                "--format",
                "{{.Mountpoint}}",
            ],
            text=True,
        ).strip()
        raise SystemExit(
            subprocess.call(
                ["podman", "unshare", sys.executable, "-B", __file__, volume]
            )
        )
    main()
