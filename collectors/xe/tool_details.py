"""Bounded command excerpts for the authenticated, redacted Observe AI tenant."""

import json
import re
import shlex
from contextvars import ContextVar

# Set only in the isolated, non-ingesting desktop review process.
reviewing = ContextVar("reviewing", default=False)

SHELL = {
    "bash",
    "shell",
    "sh",
    "zsh",
    "powershell",
    "pwsh",
    "exec_command",
    "run_terminal_command",
    "run_in_terminal",
    "local_shell",
    "terminal",
    "execute_command",
    "shell_command",
    "run_command",
}
LIMIT = 8192
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
SENSITIVE = re.compile(
    r"(?i)(?:\b(?:printenv|env\s*$|set\s*$|type\s+.*\.env)|(?:^|[\s/])(?:\.env\b|\.ssh/|\.aws/|\.netrc\b|credentials(?:\.json)?\b|auth\.json\b)|\b(?:os\.environ|process\.env)\b)"
)
PRIVATE = re.compile(
    r'(?i)(?:-----BEGIN [^\n]{0,40}PRIVATE KEY|"(?:encrypted_content|internal_chat_message_metadata_passthrough|reasoning_content)"\s*:|"(?:type|role)"\s*:\s*"(?:reasoning|system|developer|thinking|session_meta|turn_context)"|<system-reminder>|<private_reasoning>)'
)
ASSIGN = re.compile(
    r"""(?ix)(\b[\w.-]{0,60}(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|authorization|ingest|viewer)s?["']?\s{0,5}[:=]\s{0,5})(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)"""
)
FLAGS = re.compile(
    r"""(?i)(--(?:token|api-key|secret|password|cookie|auth|user)\s+|-u\s+)(?:"[^"\n]*"|'[^'\n]*'|\S+)"""
)
HEADERS = re.compile(
    r"(?im)\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:[^\n]*"
)
BEARER = re.compile(r"(?i)\b(bearer|basic)\s+[\w./+=~-]+")
LINK = re.compile(r'(?i)([?#&](?:code|token|key|signature|sig)=)[^\s&#"\']+')


def excerpt(text):
    if not isinstance(text, str) or not text:
        return ""
    if reviewing.get():
        return text
    # Inspect past the display boundary so masking precedes truncation.
    text = ANSI.sub("", text[: LIMIT * 2])
    if PRIVATE.search(text) or "\x00" in text:
        return "[sensitive or binary content omitted]"
    text = HEADERS.sub("[redacted header]", text)
    text = BEARER.sub(r"\1 [redacted]", text)
    text = LINK.sub(r"\1[redacted]", text)
    text = ASSIGN.sub(r"\1[redacted]", text)
    text = FLAGS.sub(r"\1[redacted]", text)
    return text if len(text) <= LIMIT else text[:LIMIT] + "\n… [truncated]"


def text_blocks(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(
            b["text"]
            for b in value
            if isinstance(b, dict)
            and b.get("type") in ("text", "input_text", "output_text")
            and isinstance(b.get("text"), str)
        )
    return ""


def arguments(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def command_fields(name, value):
    if str(name).lower() not in SHELL:
        return {}
    args = arguments(value)
    command = args.get("cmd") or args.get("command") or args.get("script")
    if isinstance(command, list) and all(isinstance(x, str) for x in command):
        command = shlex.join(command)
    if not isinstance(command, str) or not command:
        return {}
    fields = {"command_text": excerpt(command)}
    cwd = excerpt(
        args.get("workdir") or args.get("cwd") or args.get("working_directory")
    )
    if cwd:
        fields["command_cwd"] = cwd
    return fields


def output_fields(name, result, *, hidden=False, codex=False):
    if str(name).lower() not in SHELL | {"exec", "wait", "write_stdin"}:
        return {}
    if hidden and not reviewing.get():
        return {"command_output": "[output omitted for sensitive command]"}
    fields = {}
    data = result if isinstance(result, dict) else {}
    output = text_blocks(result)
    if data:
        output = text_blocks(
            data.get("stdout") or data.get("output") or data.get("content")
        )
        err = text_blocks(data.get("stderr") or data.get("error"))
        if err:
            fields["command_stderr"] = excerpt(err)
        code = data.get("exit_code", data.get("exitCode"))
        if type(code) == int:
            fields["command_exit"] = code
    if codex:
        # Only a direct command has a process status. An exec script can wrap
        # multiple commands and may finish even when a nested command failed.
        if name in ("exec_command", "write_stdin", "shell") and isinstance(result, str):
            m = re.search(r"^Process exited with code (-?\d{1,8})$", output, re.M)
            if m:
                fields["command_exit"] = int(m[1])
            if output.startswith("Chunk ID:") and "\nOutput:\n" in output:
                output = output.split("\nOutput:\n", 1)[1]
        elif (
            output.startswith("Script completed\nWall time ")
            and "\nOutput:\n" in output
        ):
            output = output.split("\nOutput:\n", 1)[1].lstrip("\n")
    if output.strip():
        fields["command_output"] = excerpt(output)
    elif result is not None and "command_stderr" not in fields:
        fields["command_output"] = "[no text output]"
    return fields


def codex_input(data):
    if data.get("name") == "exec" and isinstance(data.get("input"), str):
        return {"exec_script": excerpt(data["input"])}
    return command_fields(
        data.get("name", "shell"), data.get("arguments") or data.get("action")
    )


def sensitive(fields):
    return any(
        SENSITIVE.search(fields.get(k, "")) for k in ("command_text", "exec_script")
    )
