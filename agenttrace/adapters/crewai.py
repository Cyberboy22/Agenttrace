"""
Adapter for CrewAI.

CrewAI doesn't expose a LangChain-style BaseCallbackHandler the way
LangGraph does — instead `Crew(...)` and `Agent(...)` both accept a
`step_callback` (fired after every agent inner-loop step: a thought, a
tool call, or a final answer) and `task_callback` / `Crew(task_callback=...)`
(fired once a Task finishes). The objects passed to these callbacks are
plain-ish objects (AgentAction / AgentFinish / ToolResult / TaskOutput)
whose exact attributes have shifted across CrewAI versions, so this
adapter reads them defensively with getattr rather than importing CrewAI's
internal types.

Usage
-----
    from agenttrace import Tracer
    from agenttrace.adapters.crewai import CrewAITracer

    tracer = Tracer(output="trace.jsonl")
    ct = CrewAITracer(tracer)

    crew = Crew(
        agents=[...],
        tasks=[...],
        step_callback=ct.on_step,
        task_callback=ct.on_task,
    )
    crew.kickoff()

Because CrewAI's step_callback doesn't tell you when a step *starts*, only
when it ends, each step is recorded as an already-complete span (start and
end emitted back to back) rather than opened and later closed like the
LangChain adapter does.
"""

from __future__ import annotations

from typing import Optional

from ..span import SpanStatus, SpanType
from ..tracer import Tracer


class CrewAITracer:
    def __init__(self, tracer: Tracer):
        self.tracer = tracer
        self._task_counters: dict = {}

    # -- step_callback: fires per agent thought / tool call / final answer --

    def on_step(self, step_output) -> None:
        agent_role = _get(step_output, "agent", "role") or _get(step_output, "role")
        agent_id = str(agent_role) if agent_role else None

        tool = _get(step_output, "tool")
        if tool:
            self._record(
                name=str(tool),
                type=SpanType.TOOL_CALL,
                input=_get(step_output, "tool_input"),
                output=_get(step_output, "result") or _get(step_output, "output"),
                agent_id=agent_id,
                metadata={"thought": _get(step_output, "thought") or _get(step_output, "log")},
            )
            return

        text = _get(step_output, "text") or _get(step_output, "output") or _get(step_output, "return_values")
        if text is not None:
            self._record(
                name="agent_step",
                type=SpanType.AGENT,
                input=None,
                output=text,
                agent_id=agent_id,
                metadata={"raw": repr(step_output)[:2000]},
            )
            return

        # Unknown shape — record it anyway so nothing silently gets dropped.
        self._record(
            name="step",
            type=SpanType.CUSTOM,
            input=None,
            output=repr(step_output)[:2000],
            agent_id=agent_id,
        )

    # -- task_callback: fires once when a Task completes ---------------------

    def on_task(self, task_output) -> None:
        agent_role = _get(task_output, "agent")
        description = _get(task_output, "description")
        raw = _get(task_output, "raw") or _get(task_output, "result") or str(task_output)
        self._record(
            name=str(description)[:80] if description else "task",
            type=SpanType.CHAIN,
            input=description,
            output=raw,
            agent_id=str(agent_role) if agent_role else None,
            metadata={"task": True},
        )

    # -- internal ------------------------------------------------------------

    def _record(self, name, type, input, output, agent_id: Optional[str], metadata: Optional[dict] = None):
        span = self.tracer.start_span(
            name=name, type=type, input=input,
            agent_id=agent_id, agent_name=agent_id,
            metadata=metadata or {},
        )
        self.tracer.end_span(span, output=output, status=SpanStatus.SUCCESS)


def _get(obj, *names):
    """Try each attribute name in turn (objects) then each dict key
    (dicts) — covers the fact that CrewAI has represented step/task
    output as both dataclass-like objects and plain dicts across versions.
    """
    for name in names:
        if obj is None:
            return None
        if isinstance(obj, dict):
            if name in obj:
                return obj[name]
        elif hasattr(obj, name):
            return getattr(obj, name)
    return None
