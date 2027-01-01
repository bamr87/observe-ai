"""Loopback Ollama tracer. Stream through a fixed upstream, observe only inference."""

import asyncio
import json
import re
import time
import uuid

from inference import ROUTES, record

LIMIT = 4 * 1024 * 1024
HOP = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "x-observe-digest-events",
}


def prompt_text(request):
    if isinstance(request.get("prompt"), str):
        return visible(request["prompt"])
    messages = request.get("messages", request.get("input", request.get("prompt")))
    if isinstance(messages, str):
        return visible(messages)
    if isinstance(messages, list) and all(isinstance(x, str) for x in messages):
        return visible("\n".join(messages))
    if not isinstance(messages, list):
        return None
    text = []
    for m in messages:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant"):
            continue
        value = m.get("content")
        if isinstance(value, list):
            value = "\n".join(
                part["text"]
                for part in value
                if isinstance(part, dict)
                and part.get("type") in ("text", "input_text", "output_text")
                and isinstance(part.get("text"), str)
            )
        if isinstance(value, str):
            text.append(m["role"] + ": " + visible(value))
    return "\n".join(text)


def visible(text):
    return re.sub(r"<think>.*?(?:</think>|$)", "", text, flags=re.DOTALL).strip()


class Completion:
    def __init__(self):
        self.counts = {}
        self.partial = False
        self.tail = bytearray()
        self.dropping = False
        self.model = None
        self.text = ""
        self.error = None

    def feed(self, chunk):
        # Keep partial lines between transport chunks. A large response is
        # still forwarded, even if it exceeds the observation buffer.
        for part in chunk.splitlines(keepends=True):
            if not self.dropping and len(self.tail) + len(part) <= LIMIT:
                self.tail.extend(part)
            else:
                self.dropping = self.partial = True
            if part.endswith(b"\n"):
                if not self.dropping:
                    self.add(bytes(self.tail))
                self.tail.clear()
                self.dropping = False

    def add(self, line):
        data = line.removeprefix(b"data:").strip()
        if not data or data == b"[DONE]":
            return
        try:
            row = json.loads(data)
        except (ValueError, RecursionError):
            return
        if not isinstance(row, dict):
            return
        kind = row.get("type")
        if kind in ("response.completed", "message_start") and isinstance(
            row.get("response") or row.get("message"), dict
        ):
            row = row.get("response") or row.get("message")
        if isinstance(row.get("model"), str):
            self.model = row["model"]
        if row.get("error"):
            err = row["error"]
            self.error = err.get("message") if isinstance(err, dict) else str(err)
        for k in (
            "prompt_eval_count",
            "eval_count",
            "load_duration",
            "prompt_eval_duration",
            "eval_duration",
            "total_duration",
        ):
            if k in row:
                self.counts[k] = row[k]
        usage = row.get("usage")
        if isinstance(usage, dict):
            for key, target in (
                ("prompt_tokens", "prompt_eval_count"),
                ("input_tokens", "prompt_eval_count"),
                ("completion_tokens", "eval_count"),
                ("output_tokens", "eval_count"),
            ):
                if key in usage:
                    self.counts[target] = usage[key]
        choice = row
        choices = row.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            choice = choices[0]
        message = choice.get("message") or choice.get("delta")
        value = (
            message.get("content")
            if isinstance(message, dict)
            else choice.get("text") or row.get("response")
        )
        if kind == "response.output_text.delta":
            value = row.get("delta")
        if (
            kind == "content_block_delta"
            and isinstance(message, dict)
            and message.get("type") == "text_delta"
        ):
            value = message.get("text")
        if not self.text and not value:
            output = row.get("output")
            blocks = row.get("content")
            if isinstance(output, list):
                blocks = [
                    block
                    for item in output
                    if isinstance(item, dict) and isinstance(item.get("content"), list)
                    for block in item["content"]
                ]
            if isinstance(blocks, list):
                value = "".join(
                    b["text"]
                    for b in blocks
                    if isinstance(b, dict)
                    and b.get("type") in ("text", "output_text")
                    and isinstance(b.get("text"), str)
                )
        if isinstance(value, str):
            self.text += value[: max(0, 32769 - len(self.text))]


def headers(source):
    ignored = HOP.union(
        x.strip().lower() for x in source.get("Connection", "").split(",")
    )
    return [(key, value) for key, value in source.items() if key.lower() not in ignored]


def app(port=11435):
    from aiohttp import ClientError, ClientSession, ClientTimeout, DummyCookieJar, web
    from yarl import URL

    async def upstream(application):
        nonlocal session
        async with ClientSession(
            auto_decompress=False,
            cookie_jar=DummyCookieJar(),
            timeout=ClientTimeout(total=None, sock_connect=10),
            skip_auto_headers={"User-Agent", "Content-Type", "Accept-Encoding"},
        ) as session:
            yield
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    session = None
    tasks = set()

    async def forward(req):
        path = req.path.rstrip("/")
        trace = req.method == "POST" and path in ROUTES
        url = f"http://127.0.0.1:{port}" + req.rel_url.raw_path
        query = req.rel_url.raw_query_string
        body = bytearray()
        answer = Completion()
        answer.partial = (
            req.headers.get("Content-Encoding", "identity").lower() != "identity"
        )
        status = 0
        response = None
        outgoing = headers(req.headers)
        if trace:
            ref = uuid.uuid4().hex
            query = "observe_id=" + ref + ("&" + query if query else "")
            outgoing = [(k, v) for k, v in outgoing if k.lower() != "accept-encoding"]
            outgoing.append(("Accept-Encoding", "identity"))
        if query:
            url += "?" + query

        async def stream():
            async for chunk in req.content.iter_any():
                if trace:
                    if len(body) + len(chunk) <= LIMIT and not answer.partial:
                        body.extend(chunk)
                    else:
                        answer.partial = True
                        body.clear()
                yield chunk

        started = time.monotonic()
        try:
            async with session.request(
                req.method,
                URL(url, encoded=True),
                headers=outgoing,
                data=stream() if req.can_read_body else None,
                allow_redirects=False,
            ) as res:
                status = res.status
                response = web.StreamResponse(
                    status=status, headers=headers(res.headers)
                )
                await response.prepare(req)
                async for chunk in res.content.iter_any():
                    await response.write(chunk)
                    if trace:
                        answer.feed(chunk)
                await response.write_eof()
                return response
        except (OSError, ClientError, asyncio.CancelledError) as exc:
            answer.error = type(exc).__name__
            if isinstance(exc, asyncio.CancelledError):
                raise
            if response is not None:
                response.force_close()
                return response
            return web.Response(status=502, text="Ollama unavailable")
        finally:
            if trace:
                timing = (time.monotonic() - started, time.time())
                if answer.tail and not answer.dropping:
                    answer.add(bytes(answer.tail))
                try:
                    data = json.loads(body)
                except (ValueError, RecursionError):
                    data = {}
                if not isinstance(data, dict):
                    data = {}
                ids = req.headers.get("X-Observe-Digest-Events", "")
                event_ids = (
                    list(map(int, ids.split(",")))
                    if re.fullmatch(r"[0-9]{1,18}(?:,[0-9]{1,18}){0,9}", ids)
                    else []
                )
                if len(tasks) < 128:
                    task = asyncio.create_task(
                        asyncio.to_thread(
                            record,
                            ref,
                            timing,
                            path,
                            status,
                            answer.model or data.get("model"),
                            prompt_text(data),
                            visible(answer.text),
                            answer.counts,
                            source="Observe digest" if event_ids else "Local client",
                            event_ids=event_ids,
                            error=answer.error,
                            partial=answer.partial,
                        )
                    )
                    tasks.add(task)
                    task.add_done_callback(tasks.discard)
                else:
                    print("Ollama observation queue full", flush=True)

    application = web.Application(handler_args={"auto_decompress": False})
    application.cleanup_ctx.append(upstream)
    application.router.add_route("*", "/{path:.*}", forward)
    return application


if __name__ == "__main__":
    from aiohttp import web

    web.run_app(
        app(), host="127.0.0.1", port=11434, access_log=None, handler_cancellation=True
    )
