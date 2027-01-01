"""Local read-only sources. No workflow logs, inference bodies or account files."""

import json
import os
import re
import subprocess
import time
import urllib.parse
import uuid
from pathlib import Path

from grok_cloud import post
from providers import HOME, ROOT, LEGACY, envelope, millis, read_db

HUB = HOME / "bamr87"
STATE = ROOT / "source-state.json"


def key(raw):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "observe-ai:" + raw))


def grok_build(state):
    with read_db(LEGACY) as db:
        seen = {r[0] for r in db.execute("select id from sessions")}
    for f in (HOME / ".grok/sessions").glob("*/prompt_history.jsonl"):
        if f.is_symlink() or not f.resolve().is_relative_to(HOME / ".grok/sessions"):
            continue
        cwd = urllib.parse.unquote(f.parent.name)
        with f.open("rb") as stream:
            offset = state.get(str(f), 0)
            if offset <= f.stat().st_size:
                stream.seek(offset)
            while line := stream.readline():
                if not line.endswith(b"\n"):
                    break
                ref = stream.tell() - len(line)
                r = json.loads(line)
                sid = str(uuid.UUID(r["session_id"]))
                # The Agent Host already supplies the full transcript of these.
                if sid not in seen and r.get("prompt"):
                    yield envelope(
                        "grok-build",
                        sid,
                        Path(cwd).name,
                        "UserPromptSubmit",
                        millis(r["timestamp"]),
                        ref,
                        {
                            "prompt": r["prompt"],
                            "context": {"is_bash": bool(r.get("is_bash"))},
                        },
                        cwd=cwd,
                        path=f,
                    )
                state[str(f)] = stream.tell()


def benchmarks(state):
    import yaml

    for source, path in [
        ("model-plane", HUB / "projects/model-plane/catalog/eval_runs.yml"),
        ("harness", HUB / "_data/eval_runs.yml"),
    ]:
        if not path.exists():
            continue
        root = path.parent.parent
        for r in yaml.safe_load(path.read_text())["runs"]:
            fields = {
                k: str(r[k])
                for k in (
                    "date",
                    "role",
                    "model",
                    "via",
                    "provider",
                    "benchmark",
                    "passed",
                    "failed",
                    "secs",
                    "scope",
                    "score",
                    "turns",
                    "tokens",
                )
                if k in r
            }
            ref = key(source + json.dumps(fields, sort_keys=True))
            if ref in state:
                continue
            name = fields.get("role") or fields.get("benchmark")
            yield envelope(
                source,
                ref,
                source if source == "model-plane" else HUB.name,
                "SessionEnd",
                millis(fields["date"]),
                ref,
                {
                    "message": f"{name} · {fields.get('model', '')}",
                    "model": fields.get("model"),
                    "context": fields,
                },
                path=path,
                cwd=str(root),
                origin="local benchmark repository",
            )
            state[ref] = True


def actions(state):
    for repo in ("bamr87/bamr87", "bamr87/observe-ai"):
        root = HUB if repo.endswith("/bamr87") else HOME / "bash-365/observe-ai"
        fields = "databaseId,attempt,workflowName,status,conclusion,createdAt,updatedAt"
        rows = json.loads(
            subprocess.check_output(
                [
                    str(HOME / ".local/bin/gh"),
                    "run",
                    "list",
                    "-R",
                    repo,
                    "--limit",
                    "50",
                    "--json",
                    fields,
                ],
                cwd=root,
                timeout=25,
                stderr=subprocess.DEVNULL,
            )
        )
        for row in reversed(rows):
            ref = f"https://github.com/{repo}/actions/runs/{row['databaseId']}/attempts/{row['attempt']}"
            sid = key(ref)
            status = row["conclusion"] or row["status"]
            if state.get(sid) == status:
                continue
            hook = "SessionEnd" if row["status"] == "completed" else "SessionStart"
            event = envelope(
                "github-actions",
                sid,
                repo.split("/")[-1],
                hook,
                millis(row["updatedAt"]),
                row["databaseId"],
                {
                    "message": row["workflowName"] + " · " + status,
                    "status": status,
                    "context": row,
                },
                path=ref,
                cwd=str(root),
                origin="local gh checkout, remote runner cwd unknown",
            )
            event["_meta"]["session"]["slug"] = row["workflowName"] + " · " + status
            yield event
            state[sid] = status


# Parse only the access log grammar. Never copy the line, client IP or request body.
ACCESS = re.compile(
    r'^(\S+) \[GIN\] [^|]+\|\s*(\d{3})\s*\|\s*([^ |]+)\s*\|[^|]+\|\s*POST\s+"(/(?:api/(?:chat|generate|embed|embeddings)|v1/(?:chat/completions|completions|responses|embeddings)))"$'
)


def ollama(state):
    since = state.get("since", "10m")
    cwd = subprocess.check_output(
        ["podman", "inspect", "--format", "{{.Config.WorkingDir}}", "ollama"],
        timeout=10,
        text=True,
    ).strip()
    output = subprocess.check_output(
        ["podman", "logs", "--timestamps", "--since", since, "ollama"],
        stderr=subprocess.STDOUT,
        timeout=20,
    )
    for line in output.decode(errors="replace").splitlines():
        m = ACCESS.fullmatch(line)
        if not m:
            continue
        when, code, elapsed, path = m.groups()
        if when == state.get("since"):
            continue
        ts = millis(when)
        # One lane per day. Inference is separate from the digest's work hooks
        # so reviewing a batch cannot itself enqueue another batch.
        yield envelope(
            "ollama",
            key("ollama:" + when[:10]),
            "ollama",
            "Inference",
            ts,
            when,
            {
                "message": f"{path} · HTTP {code} · {elapsed}",
                "context": {"path": path, "status": int(code), "latency": elapsed},
            },
            path="podman://ollama/logs",
            cwd=cwd,
            origin="container working directory",
        )
        state["since"] = when


def poll():
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    for read, interval in (
        (grok_build, 30),
        (ollama, 30),
        (benchmarks, 600),
        (actions, 300),
    ):
        if time.time() < state.get(read.__name__ + "_next", 0):
            continue
        checkpoint = dict(state.get(read.__name__, {}))
        try:
            post(read(checkpoint))
        except Exception as exc:
            print(read.__name__, "retry", type(exc).__name__, flush=True)
            continue
        state[read.__name__] = checkpoint
        state[read.__name__ + "_next"] = time.time() + interval
        tmp = STATE.with_suffix(".tmp")
        tmp.write_text(json.dumps(state))
        tmp.replace(STATE)


if __name__ == "__main__":
    os.umask(0o077)
    while True:
        poll()
        time.sleep(15)
