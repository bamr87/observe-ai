"""Shared public event details for local providers. Exclude internal context and binary data."""

import json
import re
from tool_details import SHELL, LIMIT, SENSITIVE, arguments, reviewing

HIDDEN = "[redacted:protected content]"
SECRET_PATH = re.compile(
    r'(?i)(?:^|[/\\\s"\'])(?:\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|auth\.json|credentials(?:\.json)?|id_(?:rsa|ed25519)|[^/]+\.(?:pem|p12|pfx|key)|(?:session|rollout)-[^/]+\.jsonl)(?:$|[/\\\s"\'])'
)
PRIVATE_KEYS = {
    "encrypted_content",
    "internal_chat_message_metadata_passthrough",
    "reasoning",
    "thinking",
    "system_prompt",
    "system_instructions",
    "base_instructions",
    "developer_instructions",
    "instructions",
    "env",
    "environment",
    "headers",
    "auth",
    "authorization",
    "cookie",
    "cookies",
    "stdin",
    "chars",
    "base64",
    "image_url",
    "audio",
    "signature",
    "reasoning_content",
    "reasoning_text",
    "raw_response",
}
REVIEW_FIELDS = {
    "env",
    "environment",
    "headers",
    "auth",
    "authorization",
    "cookie",
    "cookies",
    "stdin",
    "chars",
    "signature",
}
PRIVATE_TYPES = {
    "reasoning",
    "thinking",
    "redacted_thinking",
    "image",
    "input_image",
    "audio",
    "input_audio",
    "file_attachment",
}
CONTEXT = (
    "cwd",
    "workspaceRoot",
    "prompt_id",
    "model",
    "agent_id",
    "agent_type",
    "effort",
    "permission_mode",
    "context_window",
    "status",
    "error",
    "error_details",
    "reason",
    "trigger",
    "load_reason",
    "file_path",
    "resolvedPath",
    "trigger_file_path",
    "parent_file_path",
    "memory_type",
    "level",
    "notification_type",
    "mcp_server",
    "permission_suggestions",
    "is_interrupt",
    "command_name",
    "command_args",
    "command_source",
    "expansion_type",
    "session_title",
    "approval_id",
    "context_tokens",
    "seconds_since_last_response",
    "prompt_cache_likely_expired",
    "estimated_cache_write_usd",
    "isBackgrounded",
    "toolInputTruncated",
    "toolResultTruncated",
    "stop_hook_active",
    "background_tasks",
    "session_crons",
    "source",
    "turn_id",
    "root_turn_id",
    "started_at",
    "completed_at",
    "duration_ms",
    "time_to_first_token_ms",
    "phase",
    "cli_version",
    "originator",
    "model_provider",
    "runtime_workspace_roots",
    "turnId",
    "toolTitle",
    "success",
    "finish",
    "providerID",
    "modelID",
    "cost",
    "time",
    "stop_reason",
    "version",
    "producer",
    "copilotVersion",
    "requestId",
    "permissionMode",
    "decisionSource",
    "reasoningEffort",
    "previousModel",
    "newModel",
    "toolCallId",
    "agentMode",
    "description",
    "path",
    "name",
    "pluginName",
    "invokedAtTurn",
    "result",
    "permissionRequest",
    "usage",
    "tokens",
    "metadata",
    "title",
    "errorDetails",
    "exit_code",
    "signal",
    "timed_out",
    "interrupted",
)


def clean(value, depth=0):
    if depth > 32:
        return HIDDEN
    if isinstance(value, dict):
        if str(value.get("type", "")).lower() in PRIVATE_TYPES or value.get("role") in (
            "system",
            "developer",
        ):
            return HIDDEN
        return {
            ("reasoning_tokens" if k == "reasoning" and type(v) == int else k): (
                v
                if k == "reasoning" and type(v) == int
                else HIDDEN
                if k.lower() in PRIVATE_KEYS
                and not (reviewing.get() and k.lower() in REVIEW_FIELDS)
                else clean(v, depth + 1)
            )
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [clean(v, depth + 1) for v in value]
    if isinstance(value, str) and ("\x00" in value or value.startswith("data:image/")):
        return HIDDEN
    return value


def compact(value):
    value = clean(value)
    # The HTTP event envelope has a 10 MiB ceiling. Never drop the event.
    if len(json.dumps(value)) > 3_000_000:
        return "[redacted:oversized detail]"
    return value


def context(data, extra=()):
    selected = compact(
        {
            k: data[k]
            for k in (*CONTEXT, *extra)
            if k in data
            and data[k] is not None
            and (k != "result" or "requestId" in data)
        }
    )

    return selected if isinstance(selected, dict) else {"notice": HIDDEN}


def protected_input(value):
    args = arguments(value)
    return any(
        isinstance(v, str) and (SECRET_PATH.search(v) or SENSITIVE.search(v))
        for k, v in args.items()
        if k.lower()
        in (
            "file",
            "path",
            "filepath",
            "file_path",
            "target_file",
            "filename",
            "command",
            "script",
            "cmd",
            "url",
            "target",
            "directory",
            "source_path",
        )
    )


def tool_input(name, value):
    if value is None:
        return {}
    args = arguments(value) if isinstance(value, str) else value
    if not args and isinstance(value, str):
        args = value
    if not reviewing.get() and protected_input(args):
        return {"input": HIDDEN}
    if reviewing.get():
        return {"input": compact(args)}
    if str(name).lower() in SHELL and isinstance(args, dict):
        args = {
            k: v
            for k, v in args.items()
            if k not in ("command", "cmd", "script")
            or not isinstance(v, str)
            or len(v) > LIMIT
        }
    return {"input": compact(args)} if args else {}


def tool_result(name, value, hidden=False):
    if value is None:
        return {}
    if not reviewing.get() and (
        hidden or (isinstance(value, dict) and protected_input(value))
    ):
        return {"result": HIDDEN}
    if reviewing.get():
        return {"result": compact(value)}
    if str(name).lower() in SHELL | {"exec", "wait", "write_stdin"}:
        if isinstance(value, str) and len(value) <= LIMIT:
            return {}
        if isinstance(value, dict):
            value = {
                k: v
                for k, v in value.items()
                if k
                not in ("stdout", "stderr", "output", "content", "error", "command")
                or not isinstance(v, str)
                or len(v) > LIMIT
            }
        if (
            isinstance(value, list)
            and len(json.dumps(value)) <= LIMIT
            and all(
                isinstance(b, dict)
                and b.get("type") in ("input_text", "text", "output_text")
                for b in value
            )
        ):
            return {}
    return {"result": compact(value)} if value else {}


def hook_details(hook, p):
    name = p.get("tool_name") or p.get("toolName")
    args = p.get("tool_input", p.get("toolInput"))
    details = {}
    data = context(p, ("prompt",) if hook == "UserPromptExpansion" else ())
    if data:
        details["context"] = data
    if hook in ("PreToolUse", "PermissionRequest", "PermissionDenied") or not p.get(
        "tool_use_id"
    ):
        details.update(tool_input(name, args))
    if not reviewing.get() and protected_input(args):
        for key in ("error", "error_details", "errorDetails", "metadata"):
            if key in data:
                data[key] = HIDDEN
    if hook in ("PostToolUse", "PostToolUseFailure"):
        details.update(
            tool_result(
                name,
                p.get("tool_response", p.get("toolResult", p.get("error"))),
                protected_input(args),
            )
        )
    return details
