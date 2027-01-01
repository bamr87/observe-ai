"""Backfill only request and prompt records, without advancing the live cursors."""

from providers import files, getstate, migrate, save

if __name__ == "__main__":
    state = getstate()
    for key in list(state.get("files", {})):
        if "/.codex/sessions/" in key:
            del state["files"][key]
    import sys

    migrate(
        e
        for e in files(state)
        if e["agentClass"] == "codex"
        and e["hookName"] in ("CodexRequest", "CodexInput")
    )
    if "--checkpoint" in sys.argv:
        # Only run with the provider service stopped. Preserve unrelated cursors.
        current = getstate()
        for key, pos in state["files"].items():
            if "/.codex/sessions/" in key:
                current["files"][key] = pos
        save(current)
