"""One temporary local viewer. Replay public events without moving collector cursors."""

import json
import os
from pathlib import Path
import subprocess
import time
from itertools import chain

from capture import SESSIONS, event
from providers import all_events, getstate, json_rows
from grok_cloud import agents, cloud, transcript
from sources import grok_build
from tool_details import reviewing


def codex(positions):
    for f in SESSIONS.glob("*/*/*/rollout-*.jsonl"):
        if f.is_symlink() or not f.resolve().is_relative_to(SESSIONS):
            continue
        sid = f.stem[-36:]
        pos = positions.setdefault(sid, {"id": sid, "calls": {}})
        for ref, row in json_rows(f, pos):
            try:
                item = event(row, pos, ref, private=True)
            except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
                continue
            if item:
                yield item


def remote(versions, wanted):
    for agent in agents():
        sid = agent["bcId"]
        version = (agent["updatedAtMs"], agent["status"])
        if sid in wanted and versions.get(sid) != version:
            yield from transcript(
                agent, json.loads(cloud("transcript", sid))["conversation"]
            )
            versions[sid] = version


def main():
    # The worker reads the review store in read-only mode. Its index and
    # originals live in the process, never in SQLite, stdout or a cursor.
    script = Path(__file__).with_name("review.mjs").read_text()
    cmd = [
        "podman",
        "exec",
        "-i",
        "--env",
        "OBSERVE_REVIEW_UNTIL",
        "observe-ai-review",
        "node",
        "--input-type=module",
        "-e",
        script,
    ]
    positions, versions, build = {}, {}, {}
    state = {"native": getstate().get("native", {})}
    next_cloud = 0
    reviewing.set(True)
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:

        def sync():
            worker.stdin.write(b"{}\n")
            worker.stdin.flush()
            line = worker.stdout.readline()
            if not line:
                raise SystemExit(worker.wait())
            return json.loads(line)

        def send(item):
            worker.stdin.write(json.dumps(item, ensure_ascii=False).encode() + b"\n")

        status = sync()
        reported = -1
        pending = []
        while True:
            wanted = set(status["sessions"])
            now = time.time()
            recent = []
            for e in chain(
                pending, codex(positions), all_events(state), grok_build(build)
            ):
                if e["sessionId"] in wanted:
                    send(e)
                if e["timestamp"] > (now - 90) * 1000:
                    recent.append(e)
            pending = recent
            status = sync()
            if status["matched"] != reported:
                print(
                    "Flagged", status["total"], "matched", status["matched"], flush=True
                )
                reported = status["matched"]
            if status["cloud"] and now >= next_cloud:
                next_cloud = now + 120
                try:
                    for e in remote(versions, set(status["cloud"])):
                        send(e)
                except (
                    OSError,
                    ValueError,
                    KeyError,
                    RuntimeError,
                    subprocess.TimeoutExpired,
                ):
                    print("Cloud history unavailable. Will retry.", flush=True)
                status = sync()
            time.sleep(5)
            status = sync()


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (BrokenPipeError, ConnectionResetError):
        raise SystemExit("Review worker closed")
