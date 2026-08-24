const fs = require("fs");
const path = require("path");
const assert = require("assert");
const E = require("./engine.js");

function loadFixture(name) {
  return fs.readFileSync(path.join(__dirname, "..", name), "utf8");
}

let passed = 0;
function check(desc, fn) {
  try {
    fn();
    passed++;
    console.log("ok -", desc);
  } catch (err) {
    console.error("FAIL -", desc);
    console.error(err);
    process.exitCode = 1;
  }
}

// ---- happy-path demo trace -------------------------------------------------
{
  const text = loadFixture("trace_demo.jsonl");
  const { events, warnings } = E.parseTraceText(text);

  check("parses all lines with no warnings", () => {
    assert.strictEqual(warnings.length, 0);
    assert.ok(events.length > 10);
  });

  const trace = E.buildTrace(events);

  check("session metadata captured", () => {
    assert.strictEqual(trace.sessionName, "research-crew-demo");
    assert.ok(trace.sessionStart != null);
    assert.ok(trace.sessionEnd != null);
  });

  check("not flagged as crashed", () => {
    assert.strictEqual(trace.crashed, false);
    assert.strictEqual(trace.openSpanIds.length, 0);
  });

  check("four agent lanes in first-seen order, coordinator first", () => {
    assert.strictEqual(trace.lanes.length, 4);
    assert.strictEqual(trace.lanes[0].agentId, "coordinator");
    const names = trace.lanes.map((l) => l.agentId).sort();
    assert.deepStrictEqual(names, ["coordinator", "data_analyst", "fact_checker", "web_researcher"]);
  });

  check("coordinator lane has two separate agent turns (before and after the concurrent block)", () => {
    const coordLane = trace.lanes.find((l) => l.agentId === "coordinator");
    const topLevel = coordLane.spanIds.filter((id) => coordLane.depthOf.get(id) === 0);
    assert.strictEqual(topLevel.length, 2); // plan_research turn, synthesize_report turn
    assert.strictEqual(coordLane.spanIds.length, 4); // + one llm_call nested under each turn
  });

  check("every span has a valid parent chain (no dangling parent ids)", () => {
    for (const s of trace.spans.values()) {
      if (s.parentId) assert.ok(trace.spans.has(s.parentId), `missing parent ${s.parentId} for ${s.id}`);
    }
  });

  check("layout produces monotonic non-negative x positions within bounds", () => {
    const layout = E.computeLayout(trace, { timelineWidth: 1000 });
    for (const [id, pos] of layout.positions) {
      assert.ok(pos.x >= 0, `${id} x=${pos.x} < 0`);
      assert.ok(pos.x + pos.width <= 1000 + 0.001, `${id} overflows timeline width`);
      assert.ok(pos.width >= 4, `${id} width below minimum`);
    }
    assert.ok(layout.totalHeight > 0);
    assert.strictEqual(layout.laneLayout.length, 4);
  });

  check("lane depths reflect nesting (agent span depth 0, its tool calls depth 1)", () => {
    const webLane = trace.lanes.find((l) => l.agentId === "web_researcher");
    const agentSpanId = webLane.spanIds.find((id) => trace.spans.get(id).type === "agent");
    assert.strictEqual(webLane.depthOf.get(agentSpanId), 0);
    const childIds = trace.spans.get(agentSpanId).children;
    assert.ok(childIds.length >= 2);
    for (const cid of childIds) {
      assert.strictEqual(webLane.depthOf.get(cid), 1);
    }
  });

  check("fmtRelTime and fmtDuration produce sane strings", () => {
    assert.strictEqual(E.fmtRelTime(0), "+0ms");
    assert.strictEqual(E.fmtRelTime(500), "+500ms");
    assert.strictEqual(E.fmtRelTime(1500), "+1.50s");
    assert.strictEqual(E.fmtDuration(250), "250ms");
  });

  check("activeAt returns spans correctly bounded by start/end", () => {
    const first = [...trace.spans.values()].sort((a, b) => a.startTime - b.startTime)[0];
    const activeAtStart = E.activeAt(trace, first.startTime);
    assert.ok(activeAtStart.includes(first.id));
    const activeBefore = E.activeAt(trace, first.startTime - 1);
    assert.ok(!activeBefore.includes(first.id));
  });

  check("matchesFilter: search narrows by name/agent/type substring", () => {
    const spans = [...trace.spans.values()];
    const target = spans.find((s) => s.name === "search_web");
    assert.ok(E.matchesFilter(target, { search: "search_web" }));
    assert.ok(!E.matchesFilter(target, { search: "definitely_not_present" }));
    assert.ok(E.matchesFilter(target, { search: "web_researcher" })); // matches on agent name too
  });

  check("matchesFilter: soloAgentIds isolates a lane", () => {
    const spans = [...trace.spans.values()];
    const solo = new Set(["data_analyst"]);
    for (const s of spans) {
      const shouldMatch = s.agentId === "data_analyst";
      assert.strictEqual(E.matchesFilter(s, { soloAgentIds: solo }), shouldMatch, s.id);
    }
  });
}

// ---- crash-forensics demo trace --------------------------------------------
{
  const text = loadFixture("trace_crash_demo.jsonl");
  const { events } = E.parseTraceText(text);
  const trace = E.buildTrace(events);

  check("crash trace has no session_end", () => {
    assert.strictEqual(trace.sessionEnd, null);
  });

  check("crash trace is flagged as crashed with exactly one open span", () => {
    assert.strictEqual(trace.crashed, true);
    assert.strictEqual(trace.openSpanIds.length, 1);
    const open = trace.spans.get(trace.openSpanIds[0]);
    assert.strictEqual(open.name, "query_logs");
    assert.strictEqual(open.agentId, "tech_specialist");
  });

  check("crash trace has exactly one error span (the timeout)", () => {
    assert.strictEqual(trace.errorSpanIds.length, 1);
    const errSpan = trace.spans.get(trace.errorSpanIds[0]);
    assert.strictEqual(errSpan.name, "check_status");
    assert.ok(errSpan.error.message.includes("timed out"));
  });

  check("open span still lays out with a visible width reaching the trace edge", () => {
    const layout = E.computeLayout(trace, { timelineWidth: 1000 });
    const openId = trace.openSpanIds[0];
    const pos = layout.positions.get(openId);
    assert.ok(pos.open === true);
    // it should reach (approximately) the right edge of the rendered timeline
    assert.ok(pos.x + pos.width >= 1000 - 5, `open span doesn't reach the edge: ${pos.x + pos.width}`);
  });

  check("truncated/garbage input never throws, just skips bad lines", () => {
    const garbage = 'not json\n{"event": "session_start", "trace_id": "x"}\n{"broken';
    const { events, warnings } = E.parseTraceText(garbage);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(warnings.length, 1); // "not json" is a mid-file bad line, reported
  });
}

console.log(`\n${passed} checks passed`);
if (process.exitCode) {
  console.error("SOME CHECKS FAILED");
  process.exit(1);
}
