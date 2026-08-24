"""
The Tracer: the manual, framework-agnostic instrumentation API.

Every adapter in agenttrace.adapters is just a translator that ends up
calling the same primitives defined here (start_span / end_span). If your
framework isn't LangGraph or CrewAI, this is what you reach for directly —
either the context-manager form or the decorator form.

Concurrency model
------------------
Multiple agents can be running at once (threads, or asyncio tasks). Each
needs its own idea of "what's my current parent span" so that a tool call
inside Agent B doesn't accidentally get attached to Agent A's turn. We use
contextvars.ContextVar for the parent-span stack, which is:

  * thread-safe (each thread gets its own copy on first access)
  * asyncio-safe (each Task inherits the value at creation time and can
    change it without affecting sibling tasks)

so `with tracer.agent("researcher"):` on one thread and
`with tracer.agent("writer"):` on another never cross-contaminate, and you
don't have to pass a "current span" object around by hand.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import functools
import traceback
import uuid
from typing import Any, Callable, Optional

from .span import Span, SpanStatus, SpanType, now_ms
from .storage import JsonlWriter

_parent_stack: "contextvars.ContextVar[list]" = contextvars.ContextVar(
    "agenttrace_parent_stack", default=None
)
_current_agent: "contextvars.ContextVar[Optional[tuple]]" = contextvars.ContextVar(
    "agenttrace_current_agent", default=None
)


def _get_stack() -> list:
    stack = _parent_stack.get()
    if stack is None:
        stack = []
        _parent_stack.set(stack)
    return stack


class Tracer:
    """Create one Tracer per process (or per session). Every span it emits
    is tagged with the same trace_id, so many Tracer instances writing to
    the same file (e.g. one per worker process) still merge into one
    replayable session as long as you pass the same session name — see
    `Tracer.resume`.
    """

    def __init__(
        self,
        session_name: Optional[str] = None,
        output: str = "trace.jsonl",
        trace_id: Optional[str] = None,
    ):
        self.session_name = session_name or "session"
        self.trace_id = trace_id or uuid.uuid4().hex[:12]
        self._writer = JsonlWriter(output)
        self._writer.write(
            {
                "event": "session_start",
                "trace_id": self.trace_id,
                "session_name": self.session_name,
                "start_time": now_ms(),
            }
        )
        self._closed = False

    # -- lifecycle -----------------------------------------------------

    def close(self) -> None:
        if self._closed:
            return
        self._writer.write(
            {"event": "session_end", "trace_id": self.trace_id, "end_time": now_ms()}
        )
        self._writer.close()
        self._closed = True

    def __enter__(self) -> "Tracer":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # -- low-level primitives -------------------------------------------

    def start_span(
        self,
        name: str,
        type: SpanType | str = SpanType.CUSTOM,
        input: Any = None,
        agent_id: Optional[str] = None,
        agent_name: Optional[str] = None,
        parent_id: Optional[str] = None,
        metadata: Optional[dict] = None,
        tags: Optional[list] = None,
    ) -> Span:
        stack = _get_stack()
        resolved_parent = parent_id if parent_id is not None else (stack[-1] if stack else None)

        agent_ctx = _current_agent.get()
        if agent_id is None and agent_ctx is not None:
            agent_id, agent_name = agent_ctx

        span = Span(
            name=name,
            type=SpanType(type) if not isinstance(type, SpanType) else type,
            trace_id=self.trace_id,
            parent_id=resolved_parent,
            agent_id=agent_id,
            agent_name=agent_name,
            input=input,
            metadata=metadata or {},
            tags=tags or [],
        )
        self._writer.write(span.to_start_event())
        return span

    def end_span(
        self,
        span: Span,
        output: Any = None,
        status: SpanStatus | str = SpanStatus.SUCCESS,
        error: Optional[BaseException] = None,
    ) -> None:
        span.end_time = now_ms()
        span.output = output
        if error is not None:
            span.status = SpanStatus.ERROR
            span.error = {
                "message": str(error),
                "type": type(error).__name__,
                "traceback": "".join(
                    traceback.format_exception(type(error), error, error.__traceback__)
                ),
            }
        else:
            span.status = SpanStatus(status) if not isinstance(status, SpanStatus) else status
        self._writer.write(span.to_end_event())

    # -- context-manager form --------------------------------------------

    @contextlib.contextmanager
    def span(
        self,
        name: str,
        type: SpanType | str = SpanType.CUSTOM,
        input: Any = None,
        agent_id: Optional[str] = None,
        agent_name: Optional[str] = None,
        metadata: Optional[dict] = None,
        tags: Optional[list] = None,
    ):
        """General-purpose span. `with tracer.span("parse_pdf", type="tool_call", input=path) as s:`
        Set `s.output = ...` before the block ends, or just return normally
        and pass a result via `tracer.span(...) as s: ...; s.output = result`.
        """
        s = self.start_span(
            name, type=type, input=input, agent_id=agent_id,
            agent_name=agent_name, metadata=metadata, tags=tags,
        )
        stack = _get_stack()
        stack.append(s.span_id)
        try:
            yield s
        except BaseException as e:
            self.end_span(s, error=e)
            raise
        else:
            self.end_span(s, output=s.output)
        finally:
            if stack and stack[-1] == s.span_id:
                stack.pop()

    @contextlib.contextmanager
    def agent(self, name: str, agent_id: Optional[str] = None, input: Any = None, metadata: Optional[dict] = None):
        """Marks a block of code as belonging to a given agent. Nested
        spans (tool calls, LLM calls) opened anywhere inside — including
        in helper functions that don't take a `tracer` argument — are
        automatically attributed to this agent and lane in the UI.
        """
        resolved_id = agent_id or name
        token = _current_agent.set((resolved_id, name))
        try:
            with self.span(name, type=SpanType.AGENT, input=input, agent_id=resolved_id, agent_name=name, metadata=metadata) as s:
                yield s
        finally:
            _current_agent.reset(token)

    def tool_call(self, name: str, input: Any = None, **kw):
        return self.span(name, type=SpanType.TOOL_CALL, input=input, **kw)

    def llm_call(self, name: str = "llm_call", input: Any = None, **kw):
        return self.span(name, type=SpanType.LLM_CALL, input=input, **kw)

    # -- decorator form ---------------------------------------------------

    def trace(
        self,
        name: Optional[str] = None,
        type: SpanType | str = SpanType.TOOL_CALL,
    ) -> Callable:
        """Decorator form for both sync and async functions:

            @tracer.trace(type="tool_call")
            def search(query): ...

            @tracer.trace(type="llm_call")
            async def call_model(prompt): ...
        """

        def decorator(fn: Callable) -> Callable:
            span_name = name or fn.__name__

            if asyncio.iscoroutinefunction(fn):
                @functools.wraps(fn)
                async def async_wrapper(*args, **kwargs):
                    with self.span(span_name, type=type, input=_args_repr(args, kwargs)) as s:
                        result = await fn(*args, **kwargs)
                        s.output = result
                        return result
                return async_wrapper

            @functools.wraps(fn)
            def sync_wrapper(*args, **kwargs):
                with self.span(span_name, type=type, input=_args_repr(args, kwargs)) as s:
                    result = fn(*args, **kwargs)
                    s.output = result
                    return result
            return sync_wrapper

        return decorator


def _args_repr(args: tuple, kwargs: dict) -> dict:
    out = {}
    if args:
        out["args"] = list(args)
    if kwargs:
        out["kwargs"] = kwargs
    return out
