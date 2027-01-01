import json
import time
import unittest
from unittest.mock import patch

from digest import WORK_HOOKS
from inference import ACCESS, duration_ms, record
from ollama_relay import Completion, prompt_text, visible
from sources import ollama


def access(second, path):
    return f'2027-01-01T00:00:0{second}.000000100Z [GIN] 2027/01/01 - 00:00:00 | 200 | 12ms | local | POST "{path}"'


class InferenceTests(unittest.TestCase):
    def test_timing(self):
        self.assertEqual(duration_ms("1m2.35s"), 62350)
        self.assertEqual(duration_ms("100µs"), 0.1)
        self.assertEqual(duration_ms("43ns"), 0.000043)
        self.assertIsNone(duration_ms("12ms?"))

    def test_access_cursor_and_single_record(self):
        tagged = access(3, "/api/generate?observe_id=" + "a" * 32)
        self.assertFalse(ACCESS.fullmatch(tagged))
        lines = [access(1, "/api/chat"), access(2, "/v1/messages?beta=private"), tagged]
        state = {"since": lines[0].split()[0]}
        with (
            patch(
                "sources.subprocess.check_output",
                side_effect=["/", "\n".join(lines).encode()],
            ),
            patch("sources.export_spans") as export,
        ):
            events = list(ollama(state))
        self.assertEqual(len(events), 1)
        self.assertEqual(state["since"], tagged.split()[0])
        self.assertNotIn("private", json.dumps(events))
        self.assertNotIn("model", events[0]["payload"])
        self.assertEqual(len(export.call_args.args[0]), 1)
        self.assertNotIn("Inference", WORK_HOOKS)

    def test_private_fields_never_in_trace(self):
        with (
            patch("grok_cloud.post") as send,
            patch("inference.export_spans") as export,
        ):
            record(
                "ref",
                (0.25, time.time()),
                "/api/generate",
                200,
                "qwen3-8b-cc",
                "private input",
                "private answer",
                {"prompt_eval_count": 5, "eval_count": 2, "eval_duration": 100000000},
                source="Observe digest",
                event_ids=[32],
            )
        payload = send.call_args.args[0][0]["payload"]
        self.assertEqual(payload["context"]["tokens_per_second"], 20)
        self.assertEqual(payload["context"]["event_ids"], [32])
        data = export.call_args.args[0][0]
        self.assertEqual(data["traceId"], payload["context"]["trace_id"])
        self.assertIn("qwen3-8b-cc", json.dumps(data))
        self.assertNotIn("private", json.dumps(data))

    def test_stream_and_error(self):
        chat = Completion()
        chat.add(b'{"message":{"thinking":"never","content":"Hel"}}')
        chat.add(b'{"message":{"content":"lo"},"eval_count":2}')
        self.assertEqual(chat.text, "Hello")
        self.assertEqual(chat.counts["eval_count"], 2)
        compat = Completion()
        compat.add(
            b'data: {"choices":[{"delta":{"content":"ok","reasoning_content":"never"}}]}'
        )
        compat.add(
            b'data: {"usage":{"prompt_tokens":4,"completion_tokens":2},"choices":[]}'
        )
        compat.add(b"data: [DONE]")
        self.assertEqual(compat.text, "ok")
        self.assertEqual(compat.counts["prompt_eval_count"], 4)
        failure = Completion()
        failure.add(b'{"error":"model unavailable"}')
        self.assertEqual(failure.error, "model unavailable")

    def test_text_selection(self):
        self.assertEqual(
            prompt_text(
                {
                    "messages": [
                        {"role": "system", "content": "private"},
                        {
                            "role": "user",
                            "content": [
                                {"type": "text", "text": "hello"},
                                {"type": "image_url", "url": "private"},
                            ],
                        },
                    ]
                }
            ),
            "user: hello",
        )
        self.assertEqual(visible("<think>never</think>yes"), "yes")
        self.assertEqual(visible("<think>never"), "")


class RelayTests(unittest.IsolatedAsyncioTestCase):
    async def test_through_proxy(self):
        try:
            from aiohttp import web
            from aiohttp.test_utils import TestClient, TestServer
        except ImportError:
            self.skipTest("aiohttp is installed on the XE host")
        from ollama_relay import app

        seen = []

        async def backend(req):
            seen.append(
                (
                    req.raw_path,
                    await req.read(),
                    req.headers.get("X-Observe-Digest-Events"),
                )
            )
            if req.method == "GET":
                return web.json_response({"models": []})
            reply = web.StreamResponse(headers={"Content-Type": "application/x-ndjson"})
            await reply.prepare(req)
            for chunk in (b'{"message":{"content":"o', b'k"}}\n{"eval_count":1}\n'):
                await reply.write(chunk)
            return reply

        service = web.Application()
        service.router.add_route("*", "/{path:.*}", backend)
        with patch("ollama_relay.record") as capture:
            async with (
                TestServer(service) as mock,
                TestClient(TestServer(app(mock.port))) as client,
            ):
                self.assertEqual(
                    await (await client.get("/api/tags")).json(), {"models": []}
                )
                body = b'{"model":"qwen3:8b","messages":[{"role":"user","content":"hello"}]}'
                response = await client.post(
                    "/api/chat?x=y",
                    data=body,
                    headers={"X-Observe-Digest-Events": "32,33"},
                )
                self.assertEqual(
                    await response.read(),
                    b'{"message":{"content":"ok"}}\n{"eval_count":1}\n',
                )
            capture.assert_called_once()
            self.assertEqual(
                capture.call_args.args[5:8], ("user: hello", "ok", {"eval_count": 1})
            )
            self.assertEqual(capture.call_args.kwargs["event_ids"], [32, 33])
            self.assertEqual(seen[0][0], "/api/tags")
            self.assertEqual(seen[1][1:], (body, None))
            self.assertTrue(seen[1][0].endswith("&x=y"))
            self.assertFalse(ACCESS.fullmatch(access(2, seen[1][0])))
