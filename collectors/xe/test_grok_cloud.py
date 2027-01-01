import json
import unittest
from grok_cloud import transcript


class CloudTests(unittest.TestCase):
    agent = {
        "source": "GROK_BOT",
        "bcId": "bc-example",
        "createdAtMs": 1790000000000,
        "updatedAtMs": 1790000100000,
        "modelName": "grok",
        "status": "FINISHED",
    }

    def test_visible_transcript(self):
        replies = [
            {
                "type": "MESSAGE_TYPE_HUMAN",
                "text": "Question",
                "triggeringUserInfo": {"authId": "must-hide"},
            },
            {"type": "MESSAGE_TYPE_AI", "thinking": {"text": "must-hide"}},
            {"type": "MESSAGE_TYPE_HUMAN", "isSimulatedMsg": True, "text": "must-hide"},
            {"type": "MESSAGE_TYPE_AI", "text": "Working"},
            {
                "type": "MESSAGE_TYPE_AI",
                "toolResults": [
                    {
                        "toolName": "run_terminal_cmd",
                        "toolCallId": "tc-1",
                        "startedAtMs": "1790000000010",
                        "completedAtMs": "1790000000150",
                        "rawArgs": '{"command":"pwd"}',
                        "result": {
                            "tool": "run_terminal_cmd",
                            "runTerminalCommandV2Result": {"output": "/tmp"},
                        },
                    }
                ],
            },
            {"type": "MESSAGE_TYPE_AI", "text": "Answer", "stepDurationMs": 1250},
        ]
        events = list(transcript(self.agent, replies))
        self.assertEqual(events, list(transcript(self.agent, replies)))
        self.assertEqual(
            [e["hookName"] for e in events],
            [
                "SessionStart",
                "UserPromptSubmit",
                "AgentUpdate",
                "PreToolUse",
                "PostToolUse",
                "Stop",
                "SessionEnd",
            ],
        )
        self.assertNotIn("must-hide", json.dumps(events))
        self.assertEqual(events[3]["payload"]["command_text"], "pwd")
        self.assertEqual(events[4]["payload"]["command_output"], "/tmp")
        self.assertEqual(events[4]["payload"]["duration_ms"], 140)
        self.assertEqual(
            events[3]["payload"]["tool_use_id"], events[4]["payload"]["tool_use_id"]
        )
        self.assertTrue(events[-1]["flags"]["stopsSession"])

    def test_sensitive_path_and_no_invented_result(self):
        rows = [
            {
                "type": "MESSAGE_TYPE_AI",
                "toolResults": [
                    {
                        "toolName": "read_file",
                        "toolCall": {
                            "readFileParams": {"relativeWorkspacePath": ".env"}
                        },
                        "result": {"readFileResult": {"file": "must-hide"}},
                    },
                    {"toolName": "read_file", "result": {"tool": "read_file"}},
                ],
            }
        ]
        events = list(transcript(self.agent, rows))
        self.assertNotIn("must-hide", json.dumps(events))
        self.assertIn("redacted", events[2]["payload"]["result"])
        self.assertNotIn("result", events[4]["payload"])

    def test_excludes_other_sources(self):
        with self.assertRaises(ValueError):
            list(transcript({**self.agent, "source": "GLASS"}, []))


if __name__ == "__main__":
    unittest.main()
