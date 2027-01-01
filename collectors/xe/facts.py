"""Pipe directly to the repair process. Never log local paths, IDs or errors."""

import json
import sys
from providers import HOME, LEGACY, read_db, json_rows
from identity import canonical, failure


def collect():
    sessions, agents, errors, usage = {}, {}, {}, {}
    with read_db(LEGACY) as db:
        for (
            row
        ) in db.execute("""select s.id,start_cwd,transcript_path,p.slug from sessions s
                                 left join projects p on p.id=s.project_id"""):
            sessions[row["id"]] = dict(
                cwd=row["start_cwd"], path=row["transcript_path"], slug=row["slug"]
            )
        for r in db.execute("select id,name,agent_type,description from agents"):
            if any(r[1:]):
                agents[r[0]] = dict(name=r[1], type=r[2], description=r[3])
        for r in db.execute(
            "select id,session_id,payload from events where hook_name='PostToolUseFailure'"
        ):
            p = json.loads(r[2])
            error = (
                failure(p.get("error"))
                or failure(p.get("tool_response"))
                or failure(p.get("stderr"))
            )
            if error:
                errors[f"{r[1]}:{r[0]}"] = error
    for pattern in [
        ".codex/sessions/*/*/*/rollout-*.jsonl",
        ".claude*/projects/*/*.jsonl",
        ".copilot/session-state/*/events.jsonl",
        ".grok/agent-host/projects/*/agent-transcripts/*/*.jsonl",
    ]:
        for f in HOME.glob(pattern):
            if f.is_symlink() or not f.is_file():
                continue
            sid = f.parent.name if f.name == "events.jsonl" else f.stem[-36:]
            info = sessions.setdefault(sid, {})
            info["path"] = str(f)
            for _, r in json_rows(f, {}):
                data = r.get("payload") or {}
                if r.get("type") == "session_meta":
                    info["cwd"] = data.get("cwd")
                    source = data.get("source")
                    sub = source.get("subagent") if isinstance(source, dict) else None
                    if isinstance(sub, dict):
                        info["parent"] = (sub.get("thread_spawn") or {}).get(
                            "parent_thread_id"
                        )
                if r.get("type") == "session.start":
                    info["cwd"] = ((r.get("data") or {}).get("context") or {}).get(
                        "cwd"
                    )
                if not info.get("cwd"):
                    info["cwd"] = r.get("cwd")
                if info.get("cwd"):
                    break
    for kind in ["kilo", "opencode"]:
        for base in [
            HOME / ".local/share",
            HOME / ".var/app/com.visualstudio.code/data",
        ]:
            path = base / kind / (kind + ".db")
            if not path.is_file():
                continue
            with read_db(path) as db:
                for r in db.execute("select id,directory,parent_id from session"):
                    sessions[r[0]] = dict(cwd=r[1], path=str(path), parent=r[2])
                for r in db.execute("""select id,json_extract(data,'$.tokens.cache') from part
                                       where json_extract(data,'$.type')='step-finish'"""):
                    if r[1]:
                        usage[r[0]] = json.loads(r[1])
    for info in sessions.values():
        if info.get("cwd"):
            info["project"] = canonical(info["cwd"], info.get("slug"), "")
    return dict(sessions=sessions, agents=agents, errors=errors, usage=usage)


if __name__ == "__main__":
    if sys.stdout.isatty():
        raise SystemExit("Pipe facts to the repair process")
    json.dump(collect(), sys.stdout)
