import unittest
from codex_meter import prompt_record, request_data


def row(kind, **fields):
    return dict(type=kind, payload=fields, timestamp="2027-01-01T16:45:19.968Z")


class RequestTests(unittest.TestCase):
    sample = row(
        "token_usage_record",
        response_id="response-1",
        turn_id="turn-1",
        usage={
            "input_tokens": 107218,
            "cached_input_tokens": 104513,
            "output_tokens": 295,
        },
        thread_token_usage={"input_tokens": 25218801, "cached_input_tokens": 24672107},
    )

    def test_stable_identity_and_counts(self):
        state = {}
        a = request_data(self.sample, state)
        self.assertIsNone(request_data(self.sample, state))
        self.assertEqual(a, request_data(self.sample, {"offset": 998}))
        self.assertEqual(
            a["usage"]["input_tokens"] - a["usage"]["cached_input_tokens"], 2705
        )
        self.assertNotIn("response-1", str(a))
        self.assertIsNone(request_data(row("event_msg", type="token_count"), state))
        b = request_data(
            row("token_usage_record", response_id="response-2", usage=a["usage"]), state
        )
        self.assertNotEqual(a["request_key"], b["request_key"])

    def test_transcript_order_and_private_content(self):
        state = {}
        private = row(
            "response_item",
            type="message",
            role="developer",
            content=[{"type": "input_text", "text": "private"}],
        )
        self.assertEqual(prompt_record(private), "")
        request_data(private, state)
        user = row(
            "response_item",
            type="message",
            role="user",
            content=[
                {"type": "input_text", "text": "# AGENTS.md instructions for /work"},
                {"type": "input_text", "text": "visible prompt"},
                {"type": "input_image", "image_url": "private"},
            ],
        )
        self.assertEqual(prompt_record(user), "visible prompt")
        request_data(user, state)
        request_data(
            row(
                "response_item",
                type="custom_tool_call_output",
                call_id="abc",
                output="private",
            ),
            state,
        )
        self.assertNotIn("private", str(state))
        self.assertNotIn("visible prompt", str(state))
        a = request_data(self.sample, state)
        self.assertEqual(
            a["input_refs"],
            [
                {"kind": "prompt", "at": user["timestamp"], "images": 1},
                {"kind": "tool", "id": "abc"},
            ],
        )
        self.assertNotIn("meter_refs", state)

    def test_zero_cache(self):
        d = request_data(
            row(
                "token_usage_record",
                response_id="response-3",
                usage={
                    "input_tokens": 40,
                    "cached_input_tokens": 0,
                    "output_tokens": 1,
                },
            ),
            {},
        )
        self.assertEqual(d["usage"]["cached_input_tokens"], 0)
