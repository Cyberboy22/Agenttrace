/* agenttrace replay engine — pure data/layout logic, no DOM.
 * Kept separate from rendering so it can be unit tested with Node before
 * being inlined into viewer/index.html's <script> tag.
 */

const CHANNEL_COLORS = ["ch1", "ch2", "ch3", "ch4", "ch5", "ch6", "ch7", "ch8"];

function parseTraceText(text) {
  const lines = text.split("\n");
  const events = [];
  const warnings = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch (err) {
      if (i === lines.length - 1) {
        // truncated last line — expected shape of a crashed process, not an error
        continue;
      }
      warnings.push(`line ${i + 1}: could not parse (${err.message})`);
    }
  }
  return { events, warnings };
}

function buildTrace(events) {
  const spans = new Map();
  let sessionName = null;
  let traceId = null;
  let sessionStart = null;
  let sessionEnd = null;

  for (const e of events) {
    if (e.event === "session_start") {
      sessionName = e.session_name || sessionName;
      traceId = e.trace_id || traceId;
      sessionStart = e.start_time;
    } else if (e.event === "session_end") {
      sessionEnd = e.end_time;
    } else if (e.event === "span_start") {
      spans.set(e.span_id, {
        id: e.span_id,
        parentId: e.parent_id || null,
        agentId: e.agent_id || "__unassigned__",
        agentName: e.agent_name || e.agent_id || "unassigned",
        type: e.type || "custom",
        name: e.name || "(unnamed)",
        startTime: e.start_time,
        endTime: null,
        status: "running",
        input: e.input,
        output: undefined,
        error: null,
        metadata: e.metadata || {},
        tags: e.tags || [],
        children: [],
      });
    } else if (e.event === "span_end") {
      const s = spans.get(e.span_id);
      if (!s) continue; // end for a span we never saw the start of — ignore defensively
      s.endTime = e.end_time;
      s.status = e.status || "success";
      s.output = e.output;
      s.error = e.error || null;
      s.durationMs = e.duration_ms;
    }
  }

  // link children, collect roots
  const roots = [];
  for (const s of spans.values()) {
    if (s.parentId && spans.has(s.parentId)) {
      spans.get(s.parentId).children.push(s.id);
    } else {
      roots.push(s.id);
    }
  }

  const allTimes = [];
  const errorSpanIds = [];
  const openSpanIds = [];
  for (const s of spans.values()) {
    if (s.startTime != null) allTimes.push(s.startTime);
    if (s.endTime != null) allTimes.push(s.endTime);
    if (s.status === "error") errorSpanIds.push(s.id);
    if (s.endTime == null) openSpanIds.push(s.id);
  }
  if (sessionStart != null) allTimes.push(sessionStart);
  if (sessionEnd != null) allTimes.push(sessionEnd);

  const traceStart = allTimes.length ? Math.min(...allTimes) : 0;
  // Open spans get visually extended to the latest known timestamp (or a
  // hair past it) so they render as an ongoing bar reaching the edge of
  // the recording, rather than a zero-width sliver.
  const lastKnown = allTimes.length ? Math.max(...allTimes) : 1;
  const traceEnd = lastKnown > traceStart ? lastKnown : traceStart + 1;

  for (const id of openSpanIds) {
    spans.get(id)._openEndedAt = traceEnd;
  }

  // group into lanes by agent, in first-seen order
  const laneOrder = [];
  const laneSpans = new Map();
  const sortedByStart = [...spans.values()].sort((a, b) => (a.startTime || 0) - (b.startTime || 0));
  for (const s of sortedByStart) {
    if (!laneSpans.has(s.agentId)) {
      laneSpans.set(s.agentId, []);
      laneOrder.push(s.agentId);
    }
    laneSpans.get(s.agentId).push(s.id);
  }

  const lanes = laneOrder.map((agentId, idx) => {
    const spanIds = laneSpans.get(agentId);
    const agentName = spans.get(spanIds[0]).agentName;
    // depth relative to this lane: a span's depth is 0 if its parent is
    // outside the lane (or absent), else parent's depth + 1.
    const depthOf = new Map();
    const idsInLane = new Set(spanIds);
    const getDepth = (id) => {
      if (depthOf.has(id)) return depthOf.get(id);
      const s = spans.get(id);
      let d;
      if (s.parentId && idsInLane.has(s.parentId)) {
        d = getDepth(s.parentId) + 1;
      } else {
        d = 0;
      }
      depthOf.set(id, d);
      return d;
    };
    let maxDepth = 0;
    for (const id of spanIds) maxDepth = Math.max(maxDepth, getDepth(id));

    return {
      agentId,
      agentName,
      color: CHANNEL_COLORS[idx % CHANNEL_COLORS.length],
      spanIds,
      depthOf,
      maxDepth,
    };
  });

  // flat chronological boundary list, used for step-forward/back and for
  // "what's active at time T" queries during replay
  const timeline = [];
  for (const s of spans.values()) {
    if (s.startTime != null) timeline.push({ t: s.startTime, spanId: s.id, kind: "start" });
    if (s.endTime != null) timeline.push({ t: s.endTime, spanId: s.id, kind: "end" });
  }
  timeline.sort((a, b) => a.t - b.t);

  const crashed = openSpanIds.length > 0 || sessionEnd == null;

  return {
    sessionName,
    traceId,
    sessionStart,
    sessionEnd,
    spans,
    roots,
    lanes,
    traceStart,
    traceEnd,
    errorSpanIds,
    openSpanIds,
    crashed,
    timeline,
  };
}

function computeLayout(trace, opts) {
  const {
    timelineWidth = 1000,
    rowHeight = 26,
    rowGap = 4,
    laneGapPx = 14,
    laneHeaderH = 22,
    minSpanWidth = 4,
  } = opts || {};

  const span = trace.traceEnd - trace.traceStart || 1;
  const xOf = (t) => ((t - trace.traceStart) / span) * timelineWidth;

  const positions = new Map();
  let y = 0;
  const laneLayout = [];

  for (const lane of trace.lanes) {
    const top = y;
    y += laneHeaderH;
    for (const id of lane.spanIds) {
      const s = trace.spans.get(id);
      const depth = lane.depthOf.get(id) || 0;
      const rowY = y + depth * (rowHeight + rowGap);
      const startT = s.startTime != null ? s.startTime : trace.traceStart;
      const endT = s.endTime != null ? s.endTime : s._openEndedAt != null ? s._openEndedAt : trace.traceEnd;
      const x1 = xOf(startT);
      const x2 = Math.max(xOf(endT), x1 + minSpanWidth);
      positions.set(id, {
        x: x1,
        width: x2 - x1,
        y: rowY,
        height: rowHeight,
        laneIndex: trace.lanes.indexOf(lane),
        depth,
        open: s.endTime == null,
      });
    }
    const laneHeight = laneHeaderH + (lane.maxDepth + 1) * (rowHeight + rowGap);
    laneLayout.push({ agentId: lane.agentId, agentName: lane.agentName, color: lane.color, top, height: laneHeight });
    y = top + laneHeight + laneGapPx;
  }

  return { positions, laneLayout, totalHeight: y - laneGapPx, timelineWidth, xOf };
}

function fmtRelTime(ms) {
  if (ms == null || isNaN(ms)) return "—";
  const sign = ms < 0 ? "-" : "+";
  const abs = Math.abs(ms);
  if (abs < 1000) return `${sign}${Math.round(abs)}ms`;
  return `${sign}${(abs / 1000).toFixed(2)}s`;
}

function fmtDuration(ms) {
  if (ms == null || isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

// spans active (started, not yet ended) as of time t — used by the replay
// playhead to know what to highlight as "currently executing"
function activeAt(trace, t) {
  const active = [];
  for (const s of trace.spans.values()) {
    const started = s.startTime != null && s.startTime <= t;
    const end = s.endTime != null ? s.endTime : Infinity;
    if (started && t < end) active.push(s.id);
  }
  return active;
}

function matchesFilter(span, { search, statusFilter, soloAgentIds }) {
  if (soloAgentIds && soloAgentIds.size > 0 && !soloAgentIds.has(span.agentId)) return false;
  if (statusFilter && statusFilter !== "all" && span.status !== statusFilter) return false;
  if (search) {
    const q = search.toLowerCase();
    const hay = `${span.name} ${span.agentName} ${span.type}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

const ENGINE = {
  CHANNEL_COLORS,
  parseTraceText,
  buildTrace,
  computeLayout,
  fmtRelTime,
  fmtDuration,
  activeAt,
  matchesFilter,
};

if (typeof module !== "undefined") {
  module.exports = ENGINE;
}
