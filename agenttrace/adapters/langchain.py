"""
Adapter for LangChain and LangGraph.

Both are built on the same callback-handler interface
(`langchain_core.callbacks.BaseCallbackHandler`), so one handler covers a
plain LangChain chain, a LangChain agent executor, and a LangGraph graph —
LangGraph nodes fire the standard on_chain_* / on_tool_* / on_llm_*
callbacks just like any other Runnable.

Usage
-----
    from agenttrace import Tracer
    from agenttrace.adapters.langchain import AgentTraceCallbackHandler

    tracer = Tracer(output="trace.jsonl")
    handler = AgentTraceCallbackHandler(tracer)

    graph.invoke(input, config={"callbacks": [handler]})

For a multi-agent LangGraph where each node represents a different logical
agent, pass `agent_of_run` — a callable that maps LangChain's `tags`/
`metadata` (which LangGraph populates with the current node name) to an
agent id, so spans land in the right lane in the viewer:

    handler = AgentTraceCallbackHandler(tracer, agent_of=lambda tags, meta: meta.get("langgraph_node"))

This module has no hard dependency on langchain — it only needs
`BaseCallbackHandler` to subclass, which we import lazily so the rest of
agenttrace works fine in projects that don't have LangChain installed.
"""

from __future__ import annotations

from typing import Any, Callable, Optional
from uuid import UUID

from ..span import Span, SpanType
from ..tracer import Tracer

try:
    from langchain_core.callbacks.base import BaseCallbackHandler
except ImportError:  # pragma: no cover
    try:
        from langchain.callbacks.base import BaseCallbackHandler  # older langchain
    except ImportError:
        BaseCallbackHandler = object  # lets the module import; handler will error if used


class AgentTraceCallbackHandler(BaseCallbackHandler):
    """Translates LangChain/LangGraph callback events into agenttrace spans.

    LangChain identifies each call by a `run_id` (UUID) and an optional
    `parent_run_id`. We keep a run_id -> Span map so on_*_end can find the
    span that on_*_start opened, without relying on the contextvar stack
    (LangChain's own async/parallel execution doesn't nest the way plain
    Python calls do, so `run_id` is the more reliable key here).
    """

    def __init__(
        self,
        tracer: Tracer,
        agent_of: Optional[Callable[[list, dict], Optional[str]]] = None,
    ):
        if BaseCallbackHandler is object:
            raise ImportError(
                "langchain-core is required for agenttrace.adapters.langchain. "
                "pip install langchain-core"
            )
        self.tracer = tracer
        self.agent_of = agent_of
        self._spans: dict[str, Span] = {}
        self._run_parent: dict[str, Optional[str]] = {}

    # -- helpers -----------------------------------------------------------

    def _agent(self, tags, metadata):
        if self.agent_of is None:
            return None, None
        agent_id = self.agent_of(tags or [], metadata or {})
        return (agent_id, agent_id) if agent_id else (None, None)

    def _parent_span_id(self, parent_run_id: Optional[UUID]) -> Optional[str]:
        if parent_run_id is None:
            return None
        parent_span = self._spans.get(str(parent_run_id))
        return parent_span.span_id if parent_span else None

    def _start(self, run_id, parent_run_id, name, type_, input_, tags, metadata):
        agent_id, agent_name = self._agent(tags, metadata)
        span = self.tracer.start_span(
            name=name,
            type=type_,
            input=input_,
            agent_id=agent_id,
            agent_name=agent_name,
            parent_id=self._parent_span_id(parent_run_id),
            metadata={"tags": tags or [], **(metadata or {})},
        )
        self._spans[str(run_id)] = span

    @staticmethod
    def _resolve_name(serialized, fallback_key, default, **kw):
        # Newer langchain-core (>=0.2ish) passes the actual run name via a
        # `name=` kwarg on the callback rather than inside `serialized`
        # (which is frequently None for RunnableLambda/RunnableSequence);
        # prefer that when present, then fall back to `serialized`, then
        # a hardcoded default so a span is never unnamed.
        return kw.get("name") or (serialized or {}).get(fallback_key) or default

    def _end(self, run_id, output=None, error=None):
        span = self._spans.pop(str(run_id), None)
        if span is None:
            return
        self.tracer.end_span(span, output=output, error=error)

    # -- chains (this is what LangGraph nodes emit) -------------------------

    def on_chain_start(self, serialized, inputs, *, run_id, parent_run_id=None,
                        tags=None, metadata=None, **kw):
        default = (metadata or {}).get("langgraph_node") or "chain"
        name = self._resolve_name(serialized, "name", default, **kw)
        self._start(run_id, parent_run_id, name, SpanType.CHAIN, inputs, tags, metadata)

    def on_chain_end(self, outputs, *, run_id, **kw):
        self._end(run_id, output=outputs)

    def on_chain_error(self, error, *, run_id, **kw):
        self._end(run_id, error=error)

    # -- tools ---------------------------------------------------------------

    def on_tool_start(self, serialized, input_str, *, run_id, parent_run_id=None,
                       tags=None, metadata=None, **kw):
        name = self._resolve_name(serialized, "name", "tool", **kw)
        self._start(run_id, parent_run_id, name, SpanType.TOOL_CALL, input_str, tags, metadata)

    def on_tool_end(self, output, *, run_id, **kw):
        self._end(run_id, output=output)

    def on_tool_error(self, error, *, run_id, **kw):
        self._end(run_id, error=error)

    # -- LLM / chat model calls ------------------------------------------------

    def on_llm_start(self, serialized, prompts, *, run_id, parent_run_id=None,
                      tags=None, metadata=None, **kw):
        name = self._resolve_name(serialized, "name", "llm", **kw)
        self._start(run_id, parent_run_id, name, SpanType.LLM_CALL, prompts, tags, metadata)

    def on_chat_model_start(self, serialized, messages, *, run_id, parent_run_id=None,
                             tags=None, metadata=None, **kw):
        name = self._resolve_name(serialized, "name", "chat_model", **kw)
        rendered = [[_msg_repr(m) for m in batch] for batch in messages]
        self._start(run_id, parent_run_id, name, SpanType.LLM_CALL, rendered, tags, metadata)

    def on_llm_end(self, response, *, run_id, **kw):
        try:
            output = response.dict()
        except Exception:
            output = str(response)
        self._end(run_id, output=output)

    def on_llm_error(self, error, *, run_id, **kw):
        self._end(run_id, error=error)

    # -- retrievers -------------------------------------------------------

    def on_retriever_start(self, serialized, query, *, run_id, parent_run_id=None,
                            tags=None, metadata=None, **kw):
        name = self._resolve_name(serialized, "name", "retriever", **kw)
        self._start(run_id, parent_run_id, name, SpanType.RETRIEVER, query, tags, metadata)

    def on_retriever_end(self, documents, *, run_id, **kw):
        try:
            output = [getattr(d, "page_content", str(d))[:500] for d in documents]
        except Exception:
            output = str(documents)
        self._end(run_id, output=output)

    def on_retriever_error(self, error, *, run_id, **kw):
        self._end(run_id, error=error)

    # -- agent actions (ReAct-style AgentExecutor) --------------------------

    def on_agent_action(self, action, *, run_id, **kw):
        span = self._spans.get(str(run_id))
        if span:
            span.metadata["agent_action"] = {"tool": action.tool, "tool_input": action.tool_input, "log": action.log}

    def on_agent_finish(self, finish, *, run_id, **kw):
        span = self._spans.get(str(run_id))
        if span:
            span.metadata["agent_finish"] = getattr(finish, "return_values", None)


def _msg_repr(message) -> dict:
    return {
        "type": getattr(message, "type", message.__class__.__name__),
        "content": getattr(message, "content", str(message)),
    }
