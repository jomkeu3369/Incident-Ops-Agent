"""Benchmark-only timing around the production ASGI apps and their outbound calls."""

from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from importlib import import_module
import json
import os
from pathlib import Path
import re
from time import perf_counter_ns, time_ns
from uuid import uuid4

from common import a2a_utils, backend_client

module = os.environ["PHASE8_APP"]
service = module.split(".")[0]
trace_context = ContextVar("phase8_context", default=None)
trace_pattern = re.compile(rb"00-([a-f0-9]{32})-([a-f0-9]{16})-01")
capture = Path(f"/capture/protocol-python-{service}.jsonl").open("w", encoding="utf-8")


def record(trace_id, span_id, parent_id, name, start, end):
    capture.write(json.dumps({
        "trace_id": trace_id, "span_id": span_id, "parent_id": parent_id,
        "name": name, "service": service, "start_ns": start, "end_ns": end,
    }) + "\n")


@contextmanager
def measure(name):
    context = trace_context.get()
    if context is None:
        yield None
        return
    trace_id, parent_id = context
    span_id = uuid4().hex[:16]
    token = trace_context.set((trace_id, span_id))
    start, tick = time_ns(), perf_counter_ns()
    try:
        yield trace_id, span_id, start, tick
    finally:
        record(trace_id, span_id, parent_id, name, start, start + perf_counter_ns() - tick)
        trace_context.reset(token)


def outgoing_trace():
    context = trace_context.get()
    if context is None:
        return {}
    trace_id, span_id = context
    return {"traceparent": f"00-{trace_id}-{span_id}-01"}


@asynccontextmanager
async def timed_span(name, **_):
    with measure(name):
        yield None


_auth_headers = backend_client.BackendClient._auth_headers
_rest = backend_client.BackendClient._rest


def auth_headers(self):
    return {**_auth_headers(self), **outgoing_trace()}


async def timed_rest(self, method, path, **kwargs):
    with measure("spring.rest"):
        return await _rest(self, method, path, **kwargs)


a2a_utils.extract_trace_headers = outgoing_trace
a2a_utils.traced_span = timed_span
backend_client.traced_span = timed_span
backend_client.BackendClient._auth_headers = auth_headers
backend_client.BackendClient._rest = timed_rest
application = import_module(module).app


async def app(scope, receive, send):
    if scope["type"] != "http":
        return await application(scope, receive, send)
    inbound = trace_pattern.fullmatch(dict(scope["headers"]).get(b"traceparent", b""))
    if inbound is None:
        return await application(scope, receive, send)
    trace_id, parent_id = (value.decode("ascii") for value in inbound.groups())
    token = trace_context.set((trace_id, parent_id))
    try:
        name = "agui.server" if service == "supervisor" else "a2a.worker"
        with measure(name) as (trace_id, span_id, start, tick):
            first_body = False

            async def timed_send(event):
                nonlocal first_body
                if service == "supervisor" and not first_body and event["type"] == "http.response.body" and event.get("body"):
                    first_body = True
                    record(trace_id, uuid4().hex[:16], span_id, "agui.first_body", start, start + perf_counter_ns() - tick)
                await send(event)

            return await application(scope, receive, timed_send)
    finally:
        trace_context.reset(token)
