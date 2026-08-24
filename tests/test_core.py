import asyncio
import json
import os
import threading
import time

import pytest

from agenttrace import SpanStatus, SpanType, Tracer, read_events


def _events(path):
    return list(read_events(path))


def test_basic_span_pairing(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)
    with tracer.tool_call("search", input={"q": "x"}) as s:
        s.output = {"results": [1, 2, 3]}
    tracer.close()

    events = _events(out)
    kinds = [e["event"] for e in events]
    assert kinds == ["session_start", "span_start", "span_end", "session_end"]

    start, end = events[1], events[2]
    assert start["span_id"] == end["span_id"]
    assert start["name"] == "search"
    assert start["type"] == "tool_call"
    assert end["status"] == "success"
    assert end["output"] == {"results": [1, 2, 3]}
    assert end["duration_ms"] >= 0


def test_nesting_sets_parent_id(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)
    with tracer.agent("researcher") as outer:
        with tracer.tool_call("search") as inner:
            pass
    tracer.close()

    events = {e["span_id"]: e for e in _events(out) if e["event"] == "span_start"}
    assert events[inner.span_id]["parent_id"] == outer.span_id
    assert events[outer.span_id]["parent_id"] is None


def test_agent_context_tags_nested_spans_without_explicit_agent_id(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)

    def helper():
        # note: no agent_id passed explicitly — should inherit from the
        # enclosing `tracer.agent()` block via contextvars.
        with tracer.tool_call("lookup"):
            pass

    with tracer.agent("billing_specialist"):
        helper()
    tracer.close()

    starts = [e for e in _events(out) if e["event"] == "span_start"]
    tool_span = next(e for e in starts if e["name"] == "lookup")
    assert tool_span["agent_id"] == "billing_specialist"


def test_error_span_records_status_and_reraises(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)
    with pytest.raises(ValueError):
        with tracer.tool_call("risky"):
            raise ValueError("boom")
    tracer.close()

    ends = [e for e in _events(out) if e["event"] == "span_end"]
    assert ends[0]["status"] == "error"
    assert ends[0]["error"]["message"] == "boom"
    assert ends[0]["error"]["type"] == "ValueError"
    assert "Traceback" in ends[0]["error"]["traceback"]


def test_concurrent_agents_do_not_cross_contaminate_parent(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)
    results = {}

    def run(agent_name, barrier):
        with tracer.agent(agent_name) as a:
            barrier.wait()  # force interleaving between threads
            with tracer.tool_call("step") as s:
                results[agent_name] = (a.span_id, s.span_id)

    barrier = threading.Barrier(2)
    t1 = threading.Thread(target=run, args=("agent_a", barrier))
    t2 = threading.Thread(target=run, args=("agent_b", barrier))
    t1.start(); t2.start()
    t1.join(); t2.join()
    tracer.close()

    starts = {e["span_id"]: e for e in _events(out) if e["event"] == "span_start"}
    a_agent_id, a_tool_id = results["agent_a"]
    b_agent_id, b_tool_id = results["agent_b"]

    assert starts[a_tool_id]["parent_id"] == a_agent_id
    assert starts[b_tool_id]["parent_id"] == b_agent_id
    assert starts[a_tool_id]["agent_id"] == "agent_a"
    assert starts[b_tool_id]["agent_id"] == "agent_b"


def test_decorator_sync(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)

    @tracer.trace(type="tool_call")
    def add(a, b):
        return a + b

    assert add(2, 3) == 5
    tracer.close()

    ends = [e for e in _events(out) if e["event"] == "span_end"]
    assert ends[0]["output"] == 5


def test_decorator_async(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)

    @tracer.trace(type="llm_call")
    async def call(prompt):
        await asyncio.sleep(0.01)
        return f"reply to {prompt}"

    result = asyncio.run(call("hi"))
    assert result == "reply to hi"
    tracer.close()

    ends = [e for e in _events(out) if e["event"] == "span_end"]
    assert ends[0]["output"] == "reply to hi"


def test_orphaned_span_survives_missing_close(tmp_path):
    """The whole point of the format: a span that's opened and never
    closed (simulating a crash) must still be readable."""
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)
    tracer.start_span("query_logs", type=SpanType.TOOL_CALL, input={"q": 1})
    # no end_span, no tracer.close()

    events = _events(out)
    kinds = [e["event"] for e in events]
    assert kinds == ["session_start", "span_start"]


def test_unserializable_input_falls_back_to_repr(tmp_path):
    out = str(tmp_path / "t.jsonl")
    tracer = Tracer(output=out)

    class Weird:
        def __repr__(self):
            return "<Weird!>"

    with tracer.tool_call("f", input=Weird()):
        pass
    tracer.close()

    # if this didn't crash and the file round-trips through json, we're good
    starts = [e for e in _events(out) if e["event"] == "span_start"]
    assert starts[0]["input"] == "<Weird!>"


def test_read_events_skips_truncated_last_line(tmp_path):
    out = str(tmp_path / "t.jsonl")
    with open(out, "w") as f:
        f.write(json.dumps({"event": "session_start", "trace_id": "x"}) + "\n")
        f.write('{"event": "span_start", "span_id": "abc"')  # truncated, no closing brace/newline

    events = _events(out)
    assert len(events) == 1
    assert events[0]["event"] == "session_start"
