"""User-visible Codex text for the authenticated local tenant only."""

import json


def prompt_text(text):
    start, end = (
        "<send_user_message_question_reply>",
        "</send_user_message_question_reply>",
    )
    if text.startswith(start):
        try:
            replies = json.loads(
                text.removeprefix(start).strip().removesuffix(end).strip()
            )
            return "\n".join(
                r["answer"] for r in replies if isinstance(r["answer"], str)
            )
        except (ValueError, TypeError, KeyError):
            return ""
    return text


def message(record):
    if record.get("type") != "event_msg":
        return None
    data = record["payload"]
    typ = data.get("type")
    if typ == "user_message":
        hook, key, text = (
            "UserPromptSubmit",
            "prompt",
            prompt_text(data.get("message") or ""),
        )
    elif typ == "task_complete":
        hook, key, text = (
            "Stop",
            "last_assistant_message",
            data.get("last_agent_message"),
        )
    elif typ == "agent_message" and data.get("phase") == "commentary":
        hook, key, text = "CodexUpdate", "last_assistant_message", data.get("message")
    elif (
        typ == "agent_message"
        and data.get("phase") == "final_answer"
        and data.get("delivery") == "async"
    ):
        hook, key, text = "CodexReply", "last_assistant_message", data.get("message")
    else:
        # A normal final_answer is repeated in task_complete. Emit it once.
        return None
    if not isinstance(text, str) or not text.strip():
        return None
    return hook, {key: text, "message": text[:240]}
