"""Only carry observed identity, paths and explicit native parent links."""

from functools import lru_cache
from pathlib import Path
import re

HOME = Path.home()
ROOT = HOME / ".local/share/agents-observe/codex"
LABELS = {
    "claude-code": "Claude Code",
    "claude-local": "Claude Local",
    "grok-agent-host": "Grok",
    "grok-bot": "Grok Bot",
    "copilot": "Copilot",
    "kilo": "Kilo",
    "opencode": "OpenCode",
    "codex": "Codex",
    "hermes": "Hermes",
    "grok-build": "Grok Build",
    "ollama": "Ollama",
    "model-plane": "Model Plane",
    "github-actions": "GitHub Actions",
    "harness": "Harness",
}


@lru_cache(maxsize=4096)
def canonical(cwd, slug, source):
    if source == "grok-bot":
        return source
    if cwd:
        path = Path(cwd)
        if path.is_absolute() and path.is_relative_to(HOME) and ".." not in path.parts:
            root = next(
                (p for p in (path, *path.parents) if (p / ".git").exists()), None
            )
            if root:
                slug = root.name
            elif path != HOME and slug in (None, "local", "proj", HOME.name):
                slug = path.name
    slug = (
        re.sub(r"[^a-z0-9_.-]+", "-", (slug or "local").lower()).strip("-")[:80]
        or "local"
    )
    if slug in ("bash-365-com", "bash-365.com"):
        return "bash-365"
    if slug == "grok-bot":
        return "grok-bot-repo"
    return slug


def failure(p):
    for key in (
        "error",
        "stderr",
        "command_stderr",
        "errorDetails",
        "message",
        "output",
        "content",
        "text",
    ):
        value = p.get(key) if isinstance(p, dict) else p
        if isinstance(value, list):
            value = next((reason for x in value if (reason := failure(x))), None)
        if isinstance(value, dict):
            value = failure(value)
        if (
            isinstance(value, str)
            and value.strip()
            and value != "Tool reported failure"
        ):
            return value.strip()
    return None


def enrich(e, cwd=None, path=None, parent=None, agent=None, origin=None):
    p, meta = e["payload"], e["_meta"]
    source = e["agentClass"]
    ctx = p.get("context") or {}
    current = ctx.get("cwd") or p.get("command_cwd") or cwd
    if isinstance(current, str):
        e["cwd"] = current
    else:
        current = None
    if e["hookName"] == "PostToolUseFailure":
        error = (
            failure(p.get("error"))
            or failure(ctx.get("error"))
            or failure(p.get("command_stderr"))
            or failure(p.get("result"))
            or failure(p.get("command_output"))
        )
        if error:
            p["error"] = error if len(error) <= 16384 else "[redacted:oversized error]"
    session = meta.setdefault("session", {})
    slug = canonical(cwd or current, meta["project"].get("slug"), source)
    meta["project"]["slug"] = slug
    info = session.setdefault("metadata", {})
    info.update(source=source, work_context_id=slug)
    if parent and parent != e["sessionId"]:
        info["parent_session_id"] = parent
    if cwd or current:
        session["startCwd"] = cwd or current
        info["cwd_origin"] = origin or ("source" if cwd else "event")
    if path:
        session["transcriptPath"] = str(path)
    title = LABELS.get(source, source)
    kind = p.get("agent_type") or source
    meta["agent"] = {
        "type": kind,
        "name": title if kind == source else kind,
        "description": title + " · " + kind,
        **(agent or {}),
    }
    return e
