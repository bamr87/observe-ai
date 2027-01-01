import unittest
from details import context, hook_details, tool_input, tool_result, HIDDEN
from capture import event
from tool_details import command_fields, output_fields, excerpt, sensitive


def record(kind, **fields):
    return dict(
        type="response_item",
        timestamp="2027-01-01T10:00:00Z",
        payload=dict(type=kind, call_id="demo", **fields),
    )


class CommandTests(unittest.TestCase):
    def setUp(self):
        self.state = dict(id="session", project="demo", calls={})
        self.start = record("custom_tool_call", name="exec", input='await run("pwd")')
        self.end = record(
            "custom_tool_call_output",
            output=[
                {
                    "type": "input_text",
                    "text": "Script completed\nWall time 0.2 seconds\nOutput:\n",
                },
                {"type": "input_text", "text": "/work"},
                {"type": "input_image", "image_url": "private"},
            ],
        )

    def test_codex(self):
        first = event(self.start, self.state, 12, True)["payload"]
        last = event(self.end, self.state, 13, True)["payload"]
        self.assertEqual(first["exec_script"], 'await run("pwd")')
        self.assertEqual(last["command_output"], "/work")
        self.assertNotIn("command_exit", last)

    def test_legacy(self):
        for row in [self.start, self.end]:
            p = event(row, self.state, 1, False)["payload"]
            self.assertFalse(set(p) & {"exec_script", "command_output", "command_text"})

    def test_shell(self):
        start = record(
            "function_call",
            name="exec_command",
            arguments='{"cmd":"pwd","workdir":"/tmp"}',
        )
        end = record(
            "function_call_output",
            output="Chunk ID: 1\nProcess exited with code 0\nOutput:\n/tmp",
        )
        self.assertEqual(
            event(start, self.state, 1, True)["payload"]["command_cwd"], "/tmp"
        )
        res = event(end, self.state, 2, True)["payload"]
        self.assertEqual((res["command_output"], res["command_exit"]), ("/tmp", 0))
        self.assertEqual(
            command_fields("Bash", {"command": "ls", "env": {"foo": "private"}}),
            {"command_text": "ls"},
        )
        self.assertEqual(
            output_fields("bash", {"stdout": "ok", "stderr": "err", "exit_code": 1}),
            {"command_output": "ok", "command_stderr": "err", "command_exit": 1},
        )
        self.assertEqual(
            output_fields("run_terminal_command", {"output": "ok"}),
            {"command_output": "ok"},
        )
        self.assertEqual(
            output_fields("powershell", {"content": "abc"}), {"command_output": "abc"}
        )
        self.assertEqual(output_fields("Read", "file content"), {})

    def test_details_and_masks(self):
        self.assertEqual(
            tool_input("Read", {"file_path": "/home/user/.env"}), {"input": HIDDEN}
        )
        self.assertEqual(
            tool_input("Read", {"file_path": "notes.md"})["input"]["file_path"],
            "notes.md",
        )
        self.assertEqual(
            tool_result("Read", "contents", hidden=True), {"result": HIDDEN}
        )
        self.assertEqual(
            tool_input("write_stdin", {"chars": "private"})["input"]["chars"], HIDDEN
        )
        self.assertEqual(
            tool_result("read", [{"type": "image", "data": "private"}])["result"],
            [HIDDEN],
        )
        self.assertEqual(
            tool_result("MCP", {"content": "output"})["result"]["content"], "output"
        )
        self.assertEqual(
            context({"tokens": {"reasoning": 32}})["tokens"]["reasoning_tokens"], 32
        )
        self.assertEqual(
            context({"metadata": {"reasoning": "private"}})["metadata"]["reasoning"],
            HIDDEN,
        )
        self.assertEqual(
            len(tool_result("Bash", {"stdout": "a" * 13000})["result"]["stdout"]), 13000
        )
        self.assertEqual(
            hook_details("PermissionRequest", {"tool_input": {"path": "notes.md"}})[
                "input"
            ]["path"],
            "notes.md",
        )
        fields = hook_details(
            "PostToolUse",
            {
                "tool_name": "Read",
                "tool_input": {"file_path": "/tmp/.env"},
                "tool_response": {"content": "private"},
                "error": "private",
            },
        )
        self.assertNotIn("private", str(fields))

    def test_private_codex_only(self):
        r = record(
            "function_call", name="view_image", arguments='{"path":"example.png"}'
        )
        self.assertNotIn("input", event(r, self.state, 2, False)["payload"])
        self.assertEqual(
            event(r, self.state, 2, True)["payload"]["input"]["path"], "example.png"
        )

    def test_sensitive(self):
        for text in [
            "Authorization: Bearer abc123",
            "--token abc123",
            "X_API_KEY=abc123",
            "Cookie: abc123",
            "?code=abc123",
            '{"password":"abc123"}',
            '{"type":"reasoning","text":"abc123"}',
            "-----BEGIN PRIVATE KEY-----abc123",
        ]:
            self.assertNotIn("abc123", excerpt(text))
        self.assertTrue(sensitive(command_fields("bash", {"command": "cat .env"})))
        self.start["payload"]["input"] = 'await run("cat .env")'
        event(self.start, self.state, 1, True)
        self.assertNotIn(
            "/work", event(self.end, self.state, 2, True)["payload"]["command_output"]
        )
        self.assertIn("truncated", excerpt("z" * 10000))


if __name__ == "__main__":
    unittest.main()
