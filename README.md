# agenttrace

A framework-agnostic tracer and a single-file web UI for replaying
multi-agent LLM sessions step by step — built for the moment something
goes wrong three tool calls deep in a LangGraph/CrewAI chain and you need
to reconstruct exactly what happened.

- **Tracer**: a small Python package that records agent turns, tool calls,
  and LLM calls to a plain `.jsonl` file. Thread/async-safe, so concurrent
  agents don't clobber each other's parent context.
- **Adapters** for LangChain/LangGraph (a real `BaseCallbackHandler`) and
  CrewAI (`step_callback`/`task_callback`), plus a manual API for anything
  else.
- **Viewer**: one dependency-free HTML file. Multi-agent timeline
  ("channels", oscilloscope-style), step-through replay, an inspector
  panel with input/output/errors, and — the actual point of the project —
  a trace file left behind by a **crashed** process still replays, with
  the call that never returned clearly marked.

No server, no account, no paid tier. Open `viewer/index.html` in a browser
and drag a trace file onto it.

## Why

Multi-agent frameworks are opaque when something breaks mid-chain.
Session replay tools exist, but the good ones are closed and paid. This
is small enough to read in an afternoon and it works with whatever you're
already using.

## Quickstart

```bash
pip install -e .
python examples/generic_example.py      # writes trace_generic.jsonl
agenttrace-view trace_generic.jsonl      # opens the replay UI in your browser
```

No Python at all? Open `viewer/index.html` directly (double-click it, or
`open viewer/index.html`) and click **Samples** in the top right — it
ships with two built-in example traces, including one from a session that
crashed mid-call.

## Instrumenting your own agents

### Framework-agnostic (works with anything)

```python
from agenttrace import Tracer

tracer = Tracer(session_name="my-run", output="trace.jsonl")

with tracer.agent("researcher"):
    with tracer.tool_call("search_web", input={"query": "..."}) as s:
        s.output = search(...)

    with tracer.llm_call("summarize", input={"prompt": "..."}) as s:
        s.output = call_model(...)

tracer.close()
```

Spans opened inside a `with tracer.agent(...)` block are automatically
attributed to that agent — including from helper functions that don't
take a `tracer` argument — via `contextvars`, so it's safe across threads
and asyncio tasks.

A decorator form works too:

```python
@tracer.trace(type="tool_call")
def search(query): ...

@tracer.trace(type="llm_call")
async def call_model(prompt): ...
```

### LangChain / LangGraph

Both share the same callback interface, so one handler covers a plain
chain, an `AgentExecutor`, or a LangGraph graph:

```python
from agenttrace import Tracer
from agenttrace.adapters.langchain import AgentTraceCallbackHandler

tracer = Tracer(output="trace.jsonl")
handler = AgentTraceCallbackHandler(
    tracer,
    # LangGraph puts the current node name in metadata — map it to an
    # agent id so each node gets its own lane in the viewer:
    agent_of=lambda tags, meta: meta.get("langgraph_node"),
)

graph.invoke(input, config={"callbacks": [handler]})
tracer.close()
```

Requires `langchain-core` (`pip install agenttrace[langchain]`).

### CrewAI

CrewAI's `step_callback`/`task_callback` payload shape has shifted across
versions, so this adapter reads it defensively rather than importing
CrewAI's internal types:

```python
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
tracer.close()
```

## The trace format

A trace is a `.jsonl` file — one JSON object per line, streamed as the
run happens rather than written once at the end. That's the whole design:
a span is emitted as a `span_start` event immediately, and a `span_end`
event when it finishes. If the process dies in between, the `span_start`
line is still on disk, and the viewer renders it as an open, never-closed
call — which is usually the first clue to what went wrong.

```jsonc
{"event": "session_start", "trace_id": "...", "session_name": "...", "start_time": 1234.5}
{"event": "span_start", "span_id": "...", "trace_id": "...", "parent_id": null,
 "agent_id": "researcher", "agent_name": "researcher", "type": "tool_call",
 "name": "search_web", "start_time": 1234.5, "input": {...}, "metadata": {}, "tags": []}
{"event": "span_end", "span_id": "...", "trace_id": "...", "end_time": 1234.6,
 "status": "success", "output": {...}, "error": null, "duration_ms": 100}
{"event": "session_end", "trace_id": "...", "end_time": 1234.7}
```

`type` is one of `agent`, `tool_call`, `llm_call`, `chain`, `retriever`,
`message`, `custom`. `status` is `success`, `error`, or (implicitly, by
having no matching `span_end`) `running`. This format has no framework
assumptions baked in — writing a new adapter means translating your
framework's own hooks into these two event shapes; see
`agenttrace/adapters/langchain.py` for a fairly involved example and
`agenttrace/adapters/crewai.py` for a minimal one.

## The viewer

- **Channels**: one lane per agent. Nested tool/LLM calls stack as
  sub-rows within their agent's lane.
- **Replay**: play/pause, step forward/back (steps land exactly on each
  span's start or end and select it), a draggable scrubber, speed
  control. Keyboard: `space` play/pause, `←`/`→` step, `/` search.
- **Crash forensics**: if a trace has no `session_end`, or any span was
  started and never closed, the header shows it plainly, the rail lists
  which call(s) never returned, and those spans render with a pulsing
  "still open" marker instead of quietly disappearing.
- **Inspector**: name, agent, timing, full input/output (pretty-printed),
  error + traceback, parent breadcrumb.
- **Filter**: search by name/agent/type, filter by status, solo/mute
  individual agent lanes, jump straight to any error via red tick marks
  on the scrubber.
- Loads a trace via drag-and-drop, a file picker, or `?trace=<url>` (used
  by the CLI's local server). Everything runs client-side — a trace file
  never leaves your machine.

## `agenttrace-view` CLI

```bash
agenttrace-view path/to/trace.jsonl
```

Spins up a throwaway local server (so the browser's `fetch()` isn't
blocked by `file://` CORS restrictions) and opens the viewer pointed at
your trace. `--no-open` prints the URL instead of launching a browser;
`--port` picks a specific port.

## Project layout

```
agenttrace/
  agenttrace/
    span.py, tracer.py, storage.py   # core: Span, Tracer, JSONL read/write
    cli.py                            # `agenttrace-view`
    adapters/
      langchain.py                    # BaseCallbackHandler
      crewai.py                       # step_callback / task_callback
  viewer/
    index.template.html               # markup + CSS (hand-edited)
    engine.js                         # pure parsing/layout logic
    app.js                            # DOM rendering + interaction
    index.html                        # generated — see tools/build_viewer.py
  examples/
    generic_example.py, multi_agent_demo.py, crash_demo.py
  tests/                              # pytest, core package
  tools/build_viewer.py               # assembles viewer/index.html
```

`viewer/index.html` is generated output. If you edit `index.template.html`,
`engine.js`, or `app.js`, re-run `python3 tools/build_viewer.py` (or
`npm run build`) before shipping — it also drops a copy inside
`agenttrace/_viewer_index.html` so the CLI works from an installed package,
not just a repo checkout.

## Development

```bash
pip install -e ".[dev]"
pytest tests/                    # core package: 10 cases

npm install                      # jsdom, dev-only
node viewer/engine.test.js       # pure logic vs. the real demo trace files
node smoke_test.js               # jsdom: actually boots the viewer, clicks
                                  # through load/select/filter/step/play/
                                  # crash-forensics/error flows (17 cases)
node cli_e2e_test.js             # real HTTP server -> ?trace= -> fetch() ->
                                  # rendered trace, exercising the CLI's
                                  # actual serving path end to end
```

## Known limitations

- The viewer re-renders the full SVG on every layout change rather than
  diffing — fine for the hundreds-of-spans scale a debugging session
  produces, not tuned for firehose-scale traces (thousands+ of spans).
- The CrewAI adapter reads `step_callback`/`task_callback` payloads
  defensively (`getattr` with fallbacks) because their shape has changed
  across CrewAI releases; if you hit a shape it doesn't recognize, spans
  still get recorded as a raw `repr()` rather than silently dropped —
  please open an issue with the CrewAI version.
- No AutoGen adapter yet — the generic `Tracer` API works fine as a
  stopgap (wrap AutoGen's message-passing hooks by hand), but a dedicated
  adapter would be a good contribution.

## License

MIT — see [LICENSE](LICENSE).
