"""Normalize Codex model requests independently of mutable rollout file offsets."""

import uuid
from messages import prompt_text

COUNTERS = (
    "input_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
)


def counts(data):
    return {
        k: data[k]
        for k in COUNTERS
        if isinstance(data, dict) and type(data.get(k)) is int
    }


def request_data(row, pos):
    """Use transcript order, including when tool output and usage share a timestamp.
    Do not store message bodies in cursors. Record references and counts only.
    """
    kind = row.get("type")
    data = row.get("payload")
    if not isinstance(data, dict):
        return None
    if kind == "turn_context":
        pos["model"] = data.get("model")
    if kind == "response_item":
        subtype = data.get("type")
        if subtype in ("function_call_output", "custom_tool_call_output") and data.get(
            "call_id"
        ):
            pos.setdefault("meter_refs", []).append(
                {"kind": "tool", "id": data["call_id"]}
            )
        if subtype == "message" and data.get("role") == "user":
            blocks = data.get("content") or []
            if not isinstance(blocks, list):
                return None
            visible = any(is_prompt(x) for x in blocks)
            if visible:
                pos.setdefault("meter_refs", []).append(
                    {
                        "kind": "prompt",
                        "at": row["timestamp"],
                        "images": sum(
                            isinstance(x, dict) and x.get("type") == "input_image"
                            for x in blocks
                        ),
                    }
                )
    if kind != "token_usage_record":
        return None
    usage = counts(data.get("usage"))
    totals = counts(data.get("thread_token_usage"))
    if "input_tokens" not in usage or "output_tokens" not in usage:
        return None
    ref = data.get("response_id") or totals.get("total_tokens") or row["timestamp"]
    key = uuid.uuid5(uuid.NAMESPACE_URL, "observe:codex:" + str(ref)).hex
    if pos.get("last_request") == key:
        return None
    pos["last_request"] = key
    pos["metered"] = True
    return {
        "request_key": key,
        "turn_id": data.get("turn_id"),
        "model": data.get("model") or pos.get("model"),
        "usage": usage,
        "thread_usage": totals,
        "turn_usage": counts(data.get("turn_token_usage")),
        "input_refs": pos.pop("meter_refs", []),
    }


def is_prompt(block):
    if not isinstance(block, dict) or block.get("type") != "input_text":
        return False
    text = block.get("text")
    return (
        isinstance(text, str)
        and bool(text.strip())
        and not text.lstrip().startswith(
            (
                "# AGENTS.md",
                "<environment_context>",
                "<permissions instructions>",
                "<system-reminder>",
                "<INSTRUCTIONS>",
                "<developer_instructions>",
                "<skills_instructions>",
            )
        )
    )


def prompt_record(row):
    data = row.get("payload")
    if (
        row.get("type") != "response_item"
        or not isinstance(data, dict)
        or data.get("role") != "user"
    ):
        return ""
    return "\n".join(
        prompt_text(b["text"]) for b in data.get("content", []) if is_prompt(b)
    )
