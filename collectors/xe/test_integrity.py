import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from providers import hooks, envelope
from identity import canonical
from sources import ACCESS


class IntegrityTests(unittest.TestCase):
    def test_failure_and_metadata(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "classic.db"
            db = sqlite3.connect(path)
            db.executescript("""
                create table projects(id,slug);
                create table sessions(id,project_id,start_cwd,transcript_path);
                create table agents(id,agent_class,name,description,agent_type);
                create table events(id,session_id,agent_id,hook_name,timestamp,payload,cwd);
                insert into projects values(1,'README');
                insert into sessions values('one',1,'/work/readme','/logs/one.jsonl');
                insert into agents values('a','claude-code','worker','check','test');
            """)
            for i, p in enumerate(
                [{"error": "No access"}, {"tool_response": {"stderr": "No file"}}]
            ):
                db.execute(
                    "insert into events values(?,'one','a','PostToolUseFailure',500,?,null)",
                    (i + 1, json.dumps(dict(p, tool_name="Bash"))),
                )
            db.commit()
            db.close()
            with patch("providers.LEGACY", path):
                a, b = hooks({})
            self.assertEqual(
                [e["payload"]["error"] for e in (a, b)], ["No access", "No file"]
            )
            self.assertEqual(a["_meta"]["agent"]["name"], "worker")
            self.assertEqual(a["_meta"]["session"]["transcriptPath"], "/logs/one.jsonl")
            self.assertEqual(a["cwd"], "/work/readme")

    def test_group_does_not_create_parent(self):
        for name in ("bash-365", "bash-365.com", "bash-365-com"):
            self.assertEqual(canonical(None, name, "codex"), "bash-365")
        item = envelope("kilo", "child", "README", "SessionStart", 1, 2, {})
        self.assertEqual(
            item["_meta"]["session"]["metadata"],
            dict(source="kilo", work_context_id="readme"),
        )

    def test_ollama_only_accepts_access_rows(self):
        line = '2027-01-01T00:00:00Z [GIN] 2027/01/01 - 00:00:00 | 200 | 12ms | local | POST "/api/chat"'
        self.assertTrue(ACCESS.fullmatch(line))
        self.assertFalse(ACCESS.fullmatch(line + " body"))

    def test_review_only_replays_public_text(self):
        from tool_details import reviewing, excerpt, output_fields
        from details import tool_input, tool_result, HIDDEN

        sample = "password=privateFixture123"
        self.assertNotIn("privateFixture123", excerpt(sample))
        setting = reviewing.set(True)
        try:
            self.assertEqual(excerpt(sample), sample)
            self.assertEqual(
                tool_input("Read", {"path": ".env"})["input"]["path"], ".env"
            )
            self.assertEqual(
                output_fields("bash", sample, hidden=True)["command_output"], sample
            )
            self.assertEqual(
                tool_result("read", {"type": "thinking", "text": "private"}, True)[
                    "result"
                ],
                HIDDEN,
            )
        finally:
            reviewing.reset(setting)
        self.assertNotIn("privateFixture123", excerpt(sample))
