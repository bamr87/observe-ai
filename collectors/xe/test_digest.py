"""Exercise digest scheduling and the authenticated overview on synthetic data only."""

import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import digest as d


def reply(prior, cards, ids):
    return {
        "summary": "Reviewed the batch.",
        "facts": [
            {"event_id": n, "kind": "note", "name": "event", "detail": "ok"}
            for n in ids
        ],
    }


class DigestTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        for name, path in [
            ("DIGEST_DB", root / "digest.db"),
            ("OBSERVE_DB", root / "events.db"),
        ]:
            self.enterContext(patch.object(d, name, path))
        self.src = sqlite3.connect(d.OBSERVE_DB)
        self.addCleanup(self.src.close)
        self.src.executescript("""
            CREATE TABLE projects(id,slug);
            CREATE TABLE sessions(id,slug,project_id);
            CREATE TABLE agents(id,agent_class);
            CREATE TABLE events(id INTEGER PRIMARY KEY,session_id,agent_id,hook_name,timestamp,cwd,payload);
            INSERT INTO projects VALUES(1,'demo');
            INSERT INTO sessions VALUES('old','old',1),('new','new',1),('ollama','ollama',1);
            INSERT INTO agents VALUES('a','codex'),('o','ollama');
        """)
        self.db = d.connect_digest()
        self.addCleanup(self.db.close)
        d.use_model_processor(self.db)

    def add(self, n, sid="old", hook="Stop", payload=None, ts=None):
        with self.src:
            self.src.execute(
                "INSERT INTO events VALUES(?,?,?,?,?,null,?)",
                (
                    n,
                    sid,
                    "o" if sid == "ollama" else "a",
                    hook,
                    ts or int(time.time() * 1000),
                    json.dumps(payload or {}),
                ),
            )

    def test_incremental_and_read_only(self):
        self.add(1)
        self.add(2, hook="PreToolUse")
        self.add(3, "ollama", "Inference")
        d.initialize(self.db)
        with self.assertRaises(sqlite3.OperationalError):
            self.db.execute("DELETE FROM obs.events")
        self.add(4, "new")
        with patch("digest.ask_model", side_effect=reply) as model:
            self.assertEqual(d.process_one_batch(self.db), "ok")
            self.assertEqual(model.call_args.args[2], [4])
            self.assertEqual(d.process_one_batch(self.db), "ok")
            self.assertEqual(d.process_one_batch(self.db), "idle")
            self.assertEqual(model.call_count, 2)
        self.assertEqual(d.queue_stats(self.db)["total"], 2)
        self.assertEqual(d.queue_stats(self.db)["pending"], 0)
        self.assertEqual(
            self.db.execute("select count(*) from processed").fetchone()[0], 2
        )

    def test_invalid_batch_isolated_through_restart(self):
        self.add(1)
        self.add(2, "new")
        self.add(3, "new")
        d.initialize(self.db)
        with patch("digest.ask_model", return_value=None):
            self.assertEqual(d.process_one_batch(self.db), "deferred")
        self.assertEqual(d.queue_stats(self.db)["deferred"], 2)
        self.assertEqual(d.queue_stats(self.db)["pending"], 3)
        self.db.close()
        self.db = d.connect_digest()
        self.addCleanup(self.db.close)
        d.initialize(self.db)
        with patch("digest.ask_model", side_effect=reply) as model:
            self.assertEqual(d.process_one_batch(self.db), "ok")
            self.assertEqual(model.call_args.args[2], [1])
            self.assertEqual(d.process_one_batch(self.db), "idle")
            self.db.execute("update deferred set retry_at=0")
            self.assertEqual(d.process_one_batch(self.db), "ok")
            self.assertEqual(model.call_args.args[2], [2])
            self.assertEqual(d.queue_stats(self.db)["pending"], 1)
            self.assertEqual(d.process_one_batch(self.db), "ok")
            self.assertEqual(d.queue_stats(self.db)["deferred"], 0)

    def test_transport_does_not_discard_or_defer_events(self):
        self.add(1)
        d.initialize(self.db)
        with patch("digest.ask_model", side_effect=TimeoutError):
            self.assertEqual(d.process_one_batch(self.db), "unavailable")
        q = d.queue_stats(self.db)
        self.assertEqual(
            (q["pending"], q["deferred"], q["transport_failures"]), (1, 0, 1)
        )
        self.assertIn("observe_digest_transport_failures 1", d.metrics(self.db))

    def test_repeated_traffic_links_and_window(self):
        self.add(1)
        payload = {
            "context": {"client": "Observe digest", "event_ids": [1], "status": 200},
            "prompt": "synthetic prompt",
            "result": "synthetic reply",
            "usage": {"total_tokens": 11},
        }
        self.add(2, "ollama", "Inference", payload, int(time.time() * 1000) - 3600000)
        self.add(3, "ollama", "Inference", payload)
        self.add(4, "ollama", "Inference", {"context": {"status": 500}})
        d.initialize(self.db)
        self.assertFalse(d.operations(self.db, 15)["repeated"])
        report = d.operations(self.db, 1440)
        self.assertEqual(report["links"][1], ["demo", "old"])
        self.assertEqual(report["repeated"][0]["attempts"], 2)
        self.assertEqual(report["repeated"][0]["tokens"], 22)
        self.assertEqual(sum(g["failures"] for g in report["groups"]), 1)
        self.assertNotIn("synthetic", json.dumps(report))
        self.assertEqual(sum(r["digest"] for r in report["series"]), 2)

    def test_validation(self):
        good = reply("", "", [1])
        self.assertTrue(d.valid_reply(good, [1]))
        self.assertFalse(d.valid_reply(good, [1, 2]))
        self.assertFalse(d.valid_reply(good, [2]))
        for value in [
            {},
            None,
            {"facts": [{}], "summary": "ok"},
            {"facts": "bad", "summary": "ok"},
        ]:
            self.assertFalse(d.valid_reply(value, [1]))
        self.assertIsNone(d.parse_model_json('{"summary":"missing'))
        self.assertEqual(
            d.response_schema([7])["properties"]["facts"]["items"]["properties"][
                "event_id"
            ]["enum"],
            [7],
        )

    def test_fairness_and_bounds(self):
        self.add(1, ts=5000)
        self.add(2, "new", ts=2000)
        d.initialize(self.db)
        d.mark(self.db, "batches", 3)
        with patch("digest.ask_model", side_effect=reply):
            d.process_one_batch(self.db)
            self.assertEqual(
                self.db.execute("select event_id from processed").fetchone()[0], 1
            )
            self.add(3, ts=1000)
            d.process_one_batch(self.db)
        self.assertEqual(
            tuple(
                self.db.execute(
                    "select started_ms,updated_ms from sessions where id='old'"
                ).fetchone()
            ),
            (1000, 5000),
        )

    def test_processor_mismatch_preserves_records(self):
        self.db.execute("insert into processed values(1)")
        d.mark(self.db, "processor", "old")
        with self.assertRaises(RuntimeError):
            d.use_model_processor(self.db)
        self.assertEqual(
            self.db.execute("select count(*) from processed").fetchone()[0], 1
        )
