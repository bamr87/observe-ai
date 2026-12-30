"""Ships the journal and the verdicts to a log store through a Logstash http input ([triage.elk].url), in batches, as
JSON arrays (the json codec makes one event per element). observe-ai's stack has such an input for journal lines
(stack/logstash/pipeline/30-journal-in.conf): it masks, normalizes and files them, so documents carry plain fields and
a `dataset` name, and it wants the user and password of its log intakes.

The store may be down for hours. A failed post keeps its batch and tries again after a minute. What doesn't fit in
memory (`buffer`) goes to files under `spool` and is sent first when the store is back; past `spool_mb` the oldest file
is dropped and counted. Triage never waits for any of it."""
from __future__ import annotations

import base64
import json
import threading
import time
from collections import deque
from pathlib import Path

from ..util import http


class Shipper(threading.Thread):
    def __init__(self, elk: dict, host: str) -> None:
        super().__init__(daemon=True)
        self.url, self.host = elk["url"], host
        self.user, self.password_file = elk.get("user") or "", elk.get("password_file") or ""
        self.batch, self.every = int(elk["batch"]), float(elk["every"])
        self.min_priority = int(elk["min_priority"])
        self.q: deque = deque()
        self.most = max(int(elk["buffer"]), 2)
        self.dir, self.spool_max = Path(elk["spool"]) if elk.get("spool") else None, int(elk.get("spool_mb") or 0) * 2**20
        self.lock = threading.Lock()
        self.sent = self.dropped = self.failures = 0
        self.ok_at = 0.0
        self.error = ""

    # ---- in ----------------------------------------------------------------------------------------------------
    def journal(self, ev: dict) -> None:
        if ev["prio"] > self.min_priority:
            return
        self.put({"@timestamp": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ev["ts"])) + f".{int(ev['ts'] * 1000) % 1000:03d}Z",
                  "dataset": "journal", "message": ev["msg"], "host": {"name": self.host},
                  "journal": {"priority": ev["prio"], "identifier": ev["ident"], "unit": ev["unit"],
                              "container": ev["container"] or None, "fingerprint": ev["fp"], "template": ev["template"]}})

    def doc(self, dataset: str, body: dict) -> None:
        self.put({"@timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "dataset": dataset,
                  "host": {"name": self.host}, **body})

    def put(self, d: dict) -> None:
        with self.lock:
            self.q.append(d)
            if len(self.q) > self.most:
                self.to_disk(self.most // 2)

    # ---- the files ---------------------------------------------------------------------------------------------
    def files(self) -> list[Path]:
        return sorted(self.dir.glob("*.jsonl")) if self.dir and self.dir.is_dir() else []

    def spooled(self) -> int:
        total = 0
        for p in self.files():
            try:
                total += p.stat().st_size
            except OSError:   # sent and deleted meanwhile
                continue
        return total

    def to_disk(self, n: int) -> None:
        """The n oldest documents in memory → one file. Called with the lock held."""
        docs = [self.q.popleft() for _ in range(min(n, len(self.q)))]
        if not docs:
            return
        try:
            if not self.dir or not self.spool_max:
                raise OSError("no spool")
            self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            # the name sorts by time; the documents are older than anything written later
            p = self.dir / f"{time.time_ns():020d}-{len(docs)}.jsonl"
            tmp = p.with_suffix(".tmp")
            tmp.touch(mode=0o600)
            tmp.write_text("".join(json.dumps(d, ensure_ascii=False) + "\n" for d in docs))
            tmp.replace(p)
        except OSError as e:
            self.dropped += len(docs)
            self.error = self.error or f"could not keep documents on disk: {e}"
            return
        files = self.files()
        while len(files) > 1 and self.spooled() > self.spool_max:
            old = files.pop(0)
            self.dropped += int(old.stem.split("-")[1])
            old.unlink(missing_ok=True)

    def save(self) -> None:
        """Before the daemon stops: what is still in memory would be lost, for the journal cursor is past it."""
        with self.lock:
            self.to_disk(len(self.q))

    # ---- out ---------------------------------------------------------------------------------------------------
    def post(self, batch: list[dict]) -> bool:
        headers = {}
        if self.password_file:
            try:   # read each time: a new password works without a restart
                secret = Path(self.password_file).read_text().strip()
            except OSError as e:
                self.failures += 1
                self.error = f"cannot read {self.password_file}: {e.strerror}"
                return False
            headers["authorization"] = "Basic " + base64.b64encode(f"{self.user}:{secret}".encode()).decode()
        st, raw, _ = http(self.url, timeout=10, body=batch, headers=headers)
        if st and st < 300:
            self.sent += len(batch)
            self.ok_at, self.error = time.time(), ""
            return True
        self.failures += 1
        self.error = f"{self.url}: {st or 'not answering'} {raw[:120].decode(errors='replace')}".strip()
        return False

    def send(self) -> bool:
        """Everything that waits, oldest first. False when the store did not take it."""
        for p in self.files():
            docs = []
            try:
                for line in p.read_text().splitlines():
                    try:
                        docs.append(json.loads(line))
                    except ValueError:   # half a line, from a full disk
                        self.dropped += 1
            except OSError:   # dropped meanwhile to stay under spool_mb
                continue
            for i in range(0, len(docs), self.batch):
                if not self.post(docs[i:i + self.batch]):
                    return False         # the whole file goes again: a few lines twice rather than none
            p.unlink(missing_ok=True)
        while True:
            with self.lock:
                batch = [self.q[i] for i in range(min(self.batch, len(self.q)))]
            if not batch:
                return True
            if not self.post(batch):
                return False
            with self.lock:              # put() may have moved some of them to disk meanwhile
                for d in batch:
                    if self.q and self.q[0] is d:
                        self.q.popleft()

    def run(self) -> None:
        while True:
            time.sleep(self.every if self.send() else 60)
