"""
The Span is the one data structure the whole project is built around.

Design goals for the format itself (this matters more than any code in this
repo — the code is disposable, the format is the interface):

  * Framework-agnostic. No field here assumes LangGraph, CrewAI, AutoGen,
    or anything else. Adapters translate a framework's own callback/hook
    shapes into this.
  * Streamable. A span is written as two events (start, then end) rather
    than one blob, so a trace file left behind by a process that crashed
    mid-call still shows you the call that was open when it died — that's
    the whole point of forensic replay.
  * Concurrency-safe. Every span carries the id of the agent that produced
    it and its own globally unique id, so interleaved events from several
    agents running at once can always be reassembled correctly regardless
    of what order they hit the file in.
  * Boring on purpose. Plain dataclasses, stdlib json, no pydantic/attrs
    dependency, so the core package needs nothing beyond Python 3.8+.
"""

from __future__ import annotations

import dataclasses
import enum
import itertools
import json
import time
import uuid
from typing import Any, Optional


class SpanType(str, enum.Enum):
    AGENT = "agent"           # an agent's top-level turn/step
    TOOL_CALL = "tool_call"   # a tool/function invocation
    LLM_CALL = "llm_call"     # a call to a model
    CHAIN = "chain"           # a composite/orchestration step (e.g. LangChain "chain")
    RETRIEVER = "retriever"   # a retrieval / vector-search call
    MESSAGE = "message"       # an inter-agent message/handoff
    CUSTOM = "custom"         # anything else — instrument freely


class SpanStatus(str, enum.Enum):
    RUNNING = "running"
    SUCCESS = "success"
    ERROR = "error"


# Monotonically increasing counter used only to give a stable, cheap
# tie-breaker for events that land in the same millisecond — the UI sorts
# on (timestamp, seq) so replay order is always deterministic.
_seq_counter = itertools.count()


def _new_id() -> str:
    return uuid.uuid4().hex[:12]


def now_ms() -> float:
    return time.time() * 1000.0


@dataclasses.dataclass
class Span:
    """One unit of work inside a trace: an agent step, a tool call, an LLM
    call, etc. A Span is mutable while running (tracer holds onto it) and
    is emitted to storage as two JSON events: a 'span_start' and a
    'span_end'.
    """

    name: str
    type: SpanType = SpanType.CUSTOM
    span_id: str = dataclasses.field(default_factory=_new_id)
    trace_id: str = ""                      # the session this belongs to
    parent_id: Optional[str] = None
    agent_id: Optional[str] = None          # which agent produced this
    agent_name: Optional[str] = None

    start_time: float = dataclasses.field(default_factory=now_ms)
    end_time: Optional[float] = None
    status: SpanStatus = SpanStatus.RUNNING

    input: Any = None
    output: Any = None
    error: Optional[dict] = None            # {"message": ..., "traceback": ...}
    metadata: dict = dataclasses.field(default_factory=dict)
    tags: list = dataclasses.field(default_factory=list)

    @property
    def duration_ms(self) -> Optional[float]:
        if self.end_time is None:
            return None
        return self.end_time - self.start_time

    # -- serialization -----------------------------------------------------

    def to_start_event(self) -> dict:
        return {
            "event": "span_start",
            "seq": next(_seq_counter),
            "span_id": self.span_id,
            "trace_id": self.trace_id,
            "parent_id": self.parent_id,
            "agent_id": self.agent_id,
            "agent_name": self.agent_name,
            "type": self.type.value if isinstance(self.type, SpanType) else self.type,
            "name": self.name,
            "start_time": self.start_time,
            "input": _safe(self.input),
            "metadata": _safe(self.metadata),
            "tags": self.tags,
        }

    def to_end_event(self) -> dict:
        return {
            "event": "span_end",
            "seq": next(_seq_counter),
            "span_id": self.span_id,
            "trace_id": self.trace_id,
            "end_time": self.end_time,
            "status": self.status.value if isinstance(self.status, SpanStatus) else self.status,
            "output": _safe(self.output),
            "error": self.error,
            "duration_ms": self.duration_ms,
        }


def _safe(value: Any) -> Any:
    """Best-effort conversion of arbitrary tool/LLM input-output into
    something json.dumps can handle, so instrumenting a call never crashes
    the run it's trying to observe. Falls back to repr().
    """
    try:
        json.dumps(value)
        return value
    except TypeError:
        pass

    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        try:
            return _safe(dataclasses.asdict(value))
        except Exception:
            pass

    if isinstance(value, dict):
        return {str(k): _safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_safe(v) for v in value]
    if hasattr(value, "model_dump"):  # pydantic v2
        try:
            return _safe(value.model_dump())
        except Exception:
            pass
    if hasattr(value, "dict"):  # pydantic v1 / dict-likes
        try:
            return _safe(value.dict())
        except Exception:
            pass

    try:
        return repr(value)
    except Exception:
        return f"<unrepr-able {type(value).__name__}>"
