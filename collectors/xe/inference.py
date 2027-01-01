"""Ollama request records and metadata-only OpenTelemetry spans for XE."""

import json
import re
import uuid
from datetime import datetime
from http.client import HTTPConnection, HTTPException

from providers import envelope

ROUTES = {
    "/api/chat": "chat",
    "/api/generate": "text_completion",
    "/api/embed": "embeddings",
    "/api/embeddings": "embeddings",
    "/v1/chat/completions": "chat",
    "/v1/completions": "text_completion",
    "/v1/responses": "generate_content",
    "/v1/embeddings": "embeddings",
    "/v1/messages": "chat",
}
# Discard query strings. Only our own explicitly instrumented calls already
# have a completion record and must be excluded from the access-log feed.
ACCESS = re.compile(
    r'^(\S+) \[GIN\] [^|]+\|\s*(\d{3})\s*\|\s*([^ |]+)\s*\|[^|]+\|\s*POST\s+"('
    + "|".join(map(re.escape, ROUTES))
    + r')/?(?:\?(?!observe_id=[a-f0-9]{32}(?:&|"$))[^"]*)?"$'
)
UNITS = {"h": 3600e3, "m": 60e3, "s": 1e3, "ms": 1, "µs": 1e-3, "us": 1e-3, "ns": 1e-6}


def duration_ms(value):
    parts = re.findall(r"(\d+(?:\.\d+)?)(ms|µs|us|ns|h|m|s)", value)
    if not parts or "".join(n + unit for n, unit in parts) != value:
        return None
    return round(sum(float(n) * UNITS[unit] for n, unit in parts), 6)


def inference(when, path, status, elapsed, ref, cwd=None, **fields):
    ts = int(datetime.fromisoformat(when).timestamp() * 1000)
    sid = str(uuid.uuid5(uuid.NAMESPACE_URL, "observe-ai:ollama:" + when[:10]))
    trace = uuid.uuid5(uuid.NAMESPACE_URL, "ollama:" + ref).hex
    details = fields.pop("context", {})
    details.update(path=path, status=status, latency=elapsed, trace_id=trace)
    return envelope(
        "ollama",
        sid,
        "ollama",
        "Inference",
        ts,
        ref,
        dict(
            message=f"{path} · HTTP {status} · {elapsed}",
            duration_ms=duration_ms(elapsed),
            context=details,
            **fields,
        ),
        path="podman://ollama/logs",
        cwd=cwd,
        origin="container working directory",
    )


def attributes(values):
    return [
        {
            "key": k,
            "value": {"intValue" if isinstance(v, int) else "stringValue": str(v)},
        }
        for k, v in values.items()
        if v is not None
    ]


def span(event):
    # No request text, user identifiers, arbitrary headers or model outputs
    # leave Observe AI. Only known local model families are named in Phoenix.
    p = event["payload"]
    ctx = p["context"]
    usage = p.get("usage", {})
    path, status, trace = ctx["path"], ctx["status"], ctx["trace_id"]
    end = event["timestamp"] * 1000000
    duration = int((p.get("duration_ms") or 0) * 1000000)
    model = p.get("model", "")
    return {
        "traceId": trace,
        "spanId": trace[:16],
        "kind": 2,
        "name": "ollama " + path,
        "startTimeUnixNano": str(end - duration),
        "endTimeUnixNano": str(end),
        "status": {"code": 2 if status >= 400 or p.get("error") else 1},
        "attributes": attributes(
            {
                "session.id": event["sessionId"],
                "http.response.status_code": status,
                "gen_ai.operation.name": ROUTES[path],
                "gen_ai.provider.name": "ollama",
                "gen_ai.request.model": model
                if model.removesuffix(":latest")
                in {
                    "qwen3-8b-cc",
                    "qwen3:8b",
                    "qwen2.5:14b",
                    "qwen3-vl:8b-instruct",
                    "kev:4b-q8_0",
                    "nomic-embed-text",
                }
                else None,
                "gen_ai.usage.input_tokens": usage.get("input_tokens"),
                "gen_ai.usage.output_tokens": usage.get("output_tokens"),
            }
        ),
    }


def export_spans(spans):
    if not spans:
        return
    data = {
        "resourceSpans": [
            {
                "resource": {
                    "attributes": attributes({"service.name": "default/ollama"})
                },
                "scopeSpans": [{"scope": {"name": "observe-ai.xe"}, "spans": spans}],
            }
        ]
    }
    api = HTTPConnection("127.0.0.1", 4318, timeout=2)
    try:
        api.request(
            "POST",
            "/v1/traces",
            json.dumps(data).encode(),
            {"Content-Type": "application/json"},
        )
        response = api.getresponse()
        response.read()
        if response.status != 200:
            print("Ollama trace export HTTP", response.status, flush=True)
    except (OSError, HTTPException) as exc:
        print("Ollama trace export unavailable", type(exc).__name__, flush=True)
    finally:
        api.close()


def record(
    ref,
    timing,
    path,
    status,
    model,
    prompt,
    reply,
    counts,
    *,
    source,
    event_ids=(),
    error=None,
    partial=False,
):
    """An instrumented client owns one record. Never fail the caller on telemetry loss."""
    from grok_cloud import post

    try:
        seconds, ended = timing
        elapsed = f"{seconds * 1000:.3f}ms"
        now = datetime.fromtimestamp(ended).astimezone().isoformat()
        counts = counts if isinstance(counts, dict) else {}
        iv, ov = counts.get("prompt_eval_count"), counts.get("eval_count")
        usage = {}
        for name, value in [("input_tokens", iv), ("output_tokens", ov)]:
            if type(value) is int and 0 <= value <= 2**53 - 1:
                usage[name] = value
        details = {"client": source, "event_ids": list(event_ids)}
        for field in (
            "load_duration",
            "prompt_eval_duration",
            "eval_duration",
            "total_duration",
        ):
            value = counts.get(field)
            if type(value) is int and 0 <= value <= 2**53 - 1:
                details[field + "_ms"] = round(value / 1e6, 3)
        if details.get("eval_duration_ms") and "output_tokens" in usage:
            details["tokens_per_second"] = round(
                usage["output_tokens"] * 1000 / details["eval_duration_ms"], 2
            )
        event = inference(
            now,
            path,
            status,
            elapsed,
            ref,
            model=model if isinstance(model, str) else None,
            prompt=prompt[:32768] if isinstance(prompt, str) else None,
            result=reply[:32768] if isinstance(reply, str) else None,
            error=error[:2048] if isinstance(error, str) else None,
            usage=usage or None,
            token_accounting_kind="local-gpu",
            context=details,
        )
        if partial or any(
            isinstance(v, str) and len(v) > 32768 for v in (prompt, reply)
        ):
            details["truncated"] = True
        export_spans([span(event)])
        post([event])
    except (
        ValueError,
        TypeError,
        KeyError,
        OSError,
        HTTPException,
        RuntimeError,
    ) as exc:
        print("Ollama observation unavailable", type(exc).__name__, flush=True)
