"""The agents feed against observe-ai's API: it needs a token there, and says so when it has none."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from twindash import config  # noqa: E402
from twindash.collectors import agents  # noqa: E402


class Token(unittest.TestCase):
    def poll(self, token_file: str):
        asked = []

        def jget(url, timeout=2.0, body=None, headers=None):
            asked.append((url, (headers or {}).get("authorization")))
            if headers != {"authorization": "Bearer oai_x"}:
                return {"error": {"message": "sign in"}}
            if "/recent?" in url:
                return [{"id": "s/1", "eventCount": 100, "lastActivity": 5}]
            return [{"id": 1, "hookName": "UserPromptSubmit", "timestamp": 5, "payload": {"prompt": "hello"}}]
        cfg = config.merge(config.DEFAULTS, {"agents": {"observe": "http://observe/api/", "token_file": token_file}})
        a = agents.Agents(cfg)
        with mock.patch.object(agents, "jget", jget):
            a.observe()
        return a, asked

    def test_every_call_carries_it(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "token"
            f.write_text("oai_x\n")
            a, asked = self.poll(str(f))
        self.assertTrue(a.observe_up)
        self.assertEqual([url.split("?")[0] for url, _ in asked],
                         ["http://observe/api/sessions/recent", "http://observe/api/sessions/s%2F1/events"])
        self.assertEqual({t for _, t in asked}, {"Bearer oai_x"})

    def test_without_one_it_says_what_is_wrong(self):
        a, _ = self.poll("")
        self.assertIs(a.observe_up, False)
        self.assertIn("wants another token", a.error)


if __name__ == "__main__":
    unittest.main()
