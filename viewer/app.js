/* agenttrace viewer app — DOM rendering + interaction, built on ENGINE (engine.js). */
(function () {
  "use strict";

  const SVGNS = "http://www.w3.org/2000/svg";
  const LEFT_MARGIN = 132;
  const RIGHT_PAD = 24;
  const TOP_AXIS_H = 30;
  const ROW_H = 24;
  const ROW_GAP = 5;
  const LANE_GAP = 16;
  const LANE_HEADER_H = 22;

  const el = (id) => document.getElementById(id);

  const dom = {
    fileInput: el("fileInput"),
    loadBtn: el("loadBtn"),
    loadBtnEmpty: el("loadBtnEmpty"),
    sampleBtn: el("sampleBtn"),
    sampleMenu: el("sampleMenu"),
    emptyState: el("emptyState"),
    parseError: el("parseError"),
    main: el("main"),
    sessionMeta: el("sessionMeta"),
    legend: el("legend"),
    searchInput: el("searchInput"),
    statusChips: el("statusChips"),
    crashNoteWrap: el("crashNoteWrap"),
    crashNote: el("crashNote"),
    sessionNote: el("sessionNote"),
    scopeInner: el("scopeInner"),
    svg: el("timelineSvg"),
    inspectorEmpty: el("inspectorEmpty"),
    inspectorContent: el("inspectorContent"),
    stepBackBtn: el("stepBackBtn"),
    playBtn: el("playBtn"),
    stepFwdBtn: el("stepFwdBtn"),
    scrubberTrack: el("scrubberTrack"),
    scrubberFill: el("scrubberFill"),
    scrubberHandle: el("scrubberHandle"),
    timeReadout: el("timeReadout"),
    speedSelect: el("speedSelect"),
    tooltip: el("tooltip"),
    dropOverlay: el("dropOverlay"),
    scope: el("scope"),
  };

  const state = {
    trace: null,
    layout: null,
    selectedId: null,
    search: "",
    statusFilter: "all",
    soloAgentIds: new Set(),
    currentTime: 0,
    playing: false,
    speed: 1,
    playRafId: null,
    playWallStart: 0,
    playTimeStart: 0,
    dragging: false,
  };

  const COMPRESSED_PLAY_MS = 14000; // whole trace plays out over ~14s at 1x

  // ---------------------------------------------------------------------
  // loading
  // ---------------------------------------------------------------------

  function loadTraceText(text, label) {
    const { events, warnings } = ENGINE.parseTraceText(text);
    if (events.length === 0) {
      showParseError(
        `No parseable events found${label ? " in " + label : ""}. Make sure this is a .jsonl file ` +
          `produced by agenttrace.Tracer (one JSON object per line).`
      );
      return;
    }
    const trace = ENGINE.buildTrace(events);
    if (trace.spans.size === 0) {
      showParseError(
        `Parsed ${events.length} event(s) but found no span_start events. This may be a trace ` +
          `from an incompatible version, or an empty session.`
      );
      return;
    }

    state.trace = trace;
    state.selectedId = null;
    state.soloAgentIds = new Set();
    state.search = "";
    state.statusFilter = "all";
    dom.searchInput.value = "";
    setStatusChip("all");
    state.currentTime = trace.traceStart;

    if (warnings.length) {
      console.warn("agenttrace: some lines could not be parsed:", warnings);
    }

    dom.parseError.classList.add("hidden");
    dom.emptyState.classList.add("hidden");
    dom.main.classList.remove("hidden");

    recomputeLayoutAndRender();
    renderSessionMeta();
    renderLegend();
    renderSessionNote();
    renderErrorTicks();
    // Open on the full, already-played-out picture rather than an
    // all-dimmed "nothing has happened yet" view — press play or step
    // back to replay it from the start.
    setCurrentTime(trace.traceEnd);
  }

  function showParseError(msg) {
    // The error box lives inside #emptyState, so make sure that's the
    // visible surface — otherwise an error triggered while a previous
    // trace is still on screen would be added to the DOM but invisible.
    dom.main.classList.add("hidden");
    dom.emptyState.classList.remove("hidden");
    dom.parseError.textContent = msg;
    dom.parseError.classList.remove("hidden");
  }

  // ---------------------------------------------------------------------
  // header / meta
  // ---------------------------------------------------------------------

  function renderSessionMeta() {
    const t = state.trace;
    const agentCount = t.lanes.length;
    const spanCount = t.spans.size;
    const errCount = t.errorSpanIds.length;
    const parts = [
      `<span class="name">${escapeHtml(t.sessionName || "untitled session")}</span>`,
      `<span class="sep">·</span><span>${agentCount} agent${agentCount === 1 ? "" : "s"}</span>`,
      `<span class="sep">·</span><span>${spanCount} span${spanCount === 1 ? "" : "s"}</span>`,
      `<span class="sep">·</span><span>${errCount} error${errCount === 1 ? "" : "s"}</span>`,
    ];
    if (t.crashed) {
      parts.push(`<span class="sep">·</span><span class="crash-pill">⚠ did not close cleanly</span>`);
    }
    dom.sessionMeta.innerHTML = parts.join("");
  }

  function renderSessionNote() {
    const t = state.trace;
    if (t.crashed) {
      dom.crashNoteWrap.style.display = "";
      const openList = t.openSpanIds
        .map((id) => t.spans.get(id))
        .map((s) => `<b>${escapeHtml(s.name)}</b> (${escapeHtml(s.agentName)})`)
        .join(", ");
      dom.crashNote.innerHTML = t.openSpanIds.length
        ? `No <span class="mono">session_end</span> event, and ${t.openSpanIds.length} span${t.openSpanIds.length === 1 ? "" : "s"} never returned: ${openList}. This is what a crashed process leaves behind — the open span is usually your first clue.`
        : `No <span class="mono">session_end</span> event was recorded — the process likely exited before the tracer closed.`;
    } else {
      dom.crashNoteWrap.style.display = "none";
    }
    const span = t.traceEnd - t.traceStart;
    dom.sessionNote.innerHTML = `Duration <b>${ENGINE.fmtDuration(span)}</b><br>Trace ID <span class="mono">${escapeHtml(t.traceId || "—")}</span>`;
  }

  // ---------------------------------------------------------------------
  // legend / filters
  // ---------------------------------------------------------------------

  function renderLegend() {
    dom.legend.innerHTML = "";
    for (const lane of state.trace.lanes) {
      const li = document.createElement("li");
      const muted = state.soloAgentIds.size > 0 && !state.soloAgentIds.has(lane.agentId);
      li.className = muted ? "muted" : "";
      li.innerHTML = `<span class="swatch" style="background:var(--${lane.color})"></span><span class="n">${escapeHtml(lane.agentName)}</span><span class="c">${lane.spanIds.length}</span>`;
      li.addEventListener("click", () => {
        if (state.soloAgentIds.has(lane.agentId)) {
          state.soloAgentIds.delete(lane.agentId);
        } else {
          state.soloAgentIds.add(lane.agentId);
        }
        renderLegend();
        applyFilterHighlighting();
      });
      dom.legend.appendChild(li);
    }
  }

  function setStatusChip(status) {
    state.statusFilter = status;
    for (const chip of dom.statusChips.querySelectorAll(".chip")) {
      chip.setAttribute("aria-pressed", String(chip.dataset.status === status));
    }
  }

  dom.statusChips.addEventListener("click", (e) => {
    const btn = e.target.closest(".chip");
    if (!btn) return;
    setStatusChip(btn.dataset.status);
    applyFilterHighlighting();
  });

  let searchDebounce = null;
  dom.searchInput.addEventListener("input", () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      state.search = dom.searchInput.value.trim();
      applyFilterHighlighting();
    }, 80);
  });

  function applyFilterHighlighting() {
    if (!state.trace) return;
    const opts = { search: state.search, statusFilter: state.statusFilter, soloAgentIds: state.soloAgentIds };
    for (const [id, span] of state.trace.spans) {
      const rect = document.getElementById("span-" + id);
      if (!rect) continue;
      const match = ENGINE.matchesFilter(span, opts);
      rect.classList.toggle("dimmed", !match);
    }
  }

  // ---------------------------------------------------------------------
  // timeline (SVG)
  // ---------------------------------------------------------------------

  function currentTimelineWidth() {
    const containerW = dom.scope.clientWidth || 900;
    return Math.max(320, containerW - LEFT_MARGIN - RIGHT_PAD);
  }

  function recomputeLayoutAndRender() {
    const timelineWidth = currentTimelineWidth();
    state.layout = ENGINE.computeLayout(state.trace, {
      timelineWidth,
      rowHeight: ROW_H,
      rowGap: ROW_GAP,
      laneGapPx: LANE_GAP,
      laneHeaderH: LANE_HEADER_H,
      minSpanWidth: 4,
    });
    renderTimeline();
  }

  function renderTimeline() {
    const t = state.trace;
    const layout = state.layout;
    const w = layout.timelineWidth + LEFT_MARGIN + RIGHT_PAD;
    const h = layout.totalHeight + TOP_AXIS_H + 10;

    dom.svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    dom.svg.setAttribute("height", h);
    dom.svg.innerHTML = "";

    const bgLayer = document.createElementNS(SVGNS, "g");
    const spanLayer = document.createElementNS(SVGNS, "g");
    const overlayLayer = document.createElementNS(SVGNS, "g");
    dom.svg.appendChild(bgLayer);
    dom.svg.appendChild(spanLayer);
    dom.svg.appendChild(overlayLayer);

    // -- grid + axis --------------------------------------------------
    const span = t.traceEnd - t.traceStart || 1;
    const divisions = 8;
    let gridSvg = "";
    for (let i = 0; i <= divisions; i++) {
      const frac = i / divisions;
      const x = LEFT_MARGIN + frac * layout.timelineWidth;
      const tAbs = frac * span;
      gridSvg += `<line class="grid-v${i === 0 ? " strong" : ""}" x1="${x}" y1="${TOP_AXIS_H}" x2="${x}" y2="${h - 6}" />`;
      gridSvg += `<text class="axis-label" x="${x + (i === divisions ? -2 : 4)}" y="${TOP_AXIS_H - 12}" text-anchor="${i === divisions ? "end" : "start"}">${ENGINE.fmtRelTime(tAbs)}</text>`;
    }

    // -- lane bands + labels -------------------------------------------
    let laneSvg = "";
    layout.laneLayout.forEach((lane, idx) => {
      const y = TOP_AXIS_H + lane.top;
      if (idx % 2 === 1) {
        laneSvg += `<rect class="lane-band" x="0" y="${y}" width="${w}" height="${lane.height}" fill="rgba(255,255,255,0.014)" />`;
      }
      laneSvg += `<circle cx="14" cy="${y + 12}" r="4" fill="var(--${lane.color})" />`;
      laneSvg += `<text class="lane-name" x="24" y="${y + 16}">${escapeHtml(truncate(lane.agentName, 15))}</text>`;
      laneSvg += `<line x1="0" y1="${y + lane.height + LANE_GAP / 2}" x2="${w}" y2="${y + lane.height + LANE_GAP / 2}" stroke="var(--border)" stroke-width="1" />`;
    });

    bgLayer.innerHTML = gridSvg + laneSvg;

    // -- spans ----------------------------------------------------------
    const filterOpts = { search: state.search, statusFilter: state.statusFilter, soloAgentIds: state.soloAgentIds };
    for (const [id, s] of t.spans) {
      const pos = layout.positions.get(id);
      if (!pos) continue;
      const x = LEFT_MARGIN + pos.x;
      const y = TOP_AXIS_H + pos.y;
      const lane = t.lanes.find((l) => l.agentId === s.agentId);
      const colorClass = lane ? lane.color : "ch1";

      const g = document.createElementNS(SVGNS, "g");
      const rect = document.createElementNS(SVGNS, "rect");
      rect.setAttribute("id", "span-" + id);
      rect.setAttribute("x", x);
      rect.setAttribute("y", y);
      rect.setAttribute("width", pos.width);
      rect.setAttribute("height", pos.height);
      rect.setAttribute("rx", 4);
      rect.setAttribute("fill", `var(--${colorClass})`);
      rect.setAttribute(
        "stroke",
        s.status === "error" ? "var(--error)" : s.status === "running" ? "var(--ch1)" : `var(--${colorClass})`
      );
      let cls = `span-rect status-${s.status}`;
      if (!ENGINE.matchesFilter(s, filterOpts)) cls += " dimmed";
      if (state.selectedId === id) cls += " selected";
      rect.setAttribute("class", cls);
      rect.dataset.spanId = id;

      rect.addEventListener("click", () => selectSpan(id));
      rect.addEventListener("mouseenter", (e) => showTooltip(e, s));
      rect.addEventListener("mousemove", (e) => positionTooltip(e));
      rect.addEventListener("mouseleave", hideTooltip);

      g.appendChild(rect);

      if (pos.width > 34) {
        const label = document.createElementNS(SVGNS, "text");
        label.setAttribute("x", x + 6);
        label.setAttribute("y", y + pos.height / 2 + 3.5);
        label.setAttribute("class", "span-label");
        label.textContent = truncate(s.name, Math.floor(pos.width / 6.2));
        label.style.pointerEvents = "none";
        g.appendChild(label);
      }

      if (s.status === "error") {
        const dot = document.createElementNS(SVGNS, "circle");
        dot.setAttribute("cx", x + pos.width - 5);
        dot.setAttribute("cy", y + 5);
        dot.setAttribute("r", 3.5);
        dot.setAttribute("fill", "var(--error)");
        g.appendChild(dot);
      } else if (pos.open) {
        const dot = document.createElementNS(SVGNS, "circle");
        dot.setAttribute("cx", x + pos.width - 6);
        dot.setAttribute("cy", y + pos.height / 2);
        dot.setAttribute("r", 3);
        dot.setAttribute("fill", "var(--ch1)");
        dot.setAttribute("class", "pulse-dot");
        g.appendChild(dot);
      }

      spanLayer.appendChild(g);
    }

    // -- playhead ---------------------------------------------------------
    const playhead = document.createElementNS(SVGNS, "line");
    playhead.setAttribute("id", "playhead");
    playhead.setAttribute("class", "playhead-line");
    playhead.setAttribute("y1", TOP_AXIS_H - 4);
    playhead.setAttribute("y2", h - 4);
    overlayLayer.appendChild(playhead);

    updatePlayheadPosition();
  }

  function truncate(str, n) {
    if (!str) return "";
    return str.length > n ? str.slice(0, Math.max(1, n - 1)) + "…" : str;
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  // ---------------------------------------------------------------------
  // tooltip
  // ---------------------------------------------------------------------

  function showTooltip(e, span) {
    dom.tooltip.innerHTML =
      `<div class="t-name">${escapeHtml(span.name)}</div>` +
      `<div class="t-meta">${escapeHtml(span.agentName)} · ${span.type} · ${span.status}${
        span.durationMs != null ? " · " + ENGINE.fmtDuration(span.durationMs) : ""
      }</div>`;
    dom.tooltip.classList.remove("hidden");
    positionTooltip(e);
  }
  function positionTooltip(e) {
    dom.tooltip.style.left = e.clientX + 14 + "px";
    dom.tooltip.style.top = e.clientY + 14 + "px";
  }
  function hideTooltip() {
    dom.tooltip.classList.add("hidden");
  }

  // ---------------------------------------------------------------------
  // selection + inspector
  // ---------------------------------------------------------------------

  function selectSpan(id) {
    const prev = state.selectedId;
    state.selectedId = id;
    if (prev) {
      const prevRect = document.getElementById("span-" + prev);
      if (prevRect) prevRect.classList.remove("selected");
    }
    const rect = document.getElementById("span-" + id);
    if (rect) rect.classList.add("selected");
    renderInspector(id);
  }

  function renderInspector(id) {
    const s = state.trace.spans.get(id);
    if (!s) {
      dom.inspectorEmpty.classList.remove("hidden");
      dom.inspectorContent.classList.add("hidden");
      return;
    }
    dom.inspectorEmpty.classList.add("hidden");
    dom.inspectorContent.classList.remove("hidden");

    const lane = state.trace.lanes.find((l) => l.agentId === s.agentId);
    const colorVar = lane ? `var(--${lane.color})` : "var(--ch1)";
    const rel = s.startTime != null ? ENGINE.fmtRelTime(s.startTime - state.trace.traceStart) : "—";
    const dur = s.durationMs != null ? ENGINE.fmtDuration(s.durationMs) : s.endTime == null ? "still running" : "—";

    let html = "";
    html += `<span class="insp-badge ${s.status}">${s.status}</span>`;
    html += `<div class="insp-title">${escapeHtml(s.name)}</div>`;
    html += `<div class="insp-sub"><span class="swatch" style="background:${colorVar}"></span>${escapeHtml(s.agentName)} · ${escapeHtml(s.type)}</div>`;

    if (s.endTime == null) {
      html += `<div class="insp-open-note">This span was started but never completed — no matching return was recorded before the session ended. It's usually the most direct clue to what failed.</div>`;
    }

    html += `<div class="insp-grid">`;
    html += statBlock("Started at", rel);
    html += statBlock("Duration", dur);
    html += `</div>`;

    // breadcrumb
    const chain = [];
    let cur = s;
    while (cur.parentId && state.trace.spans.has(cur.parentId)) {
      cur = state.trace.spans.get(cur.parentId);
      chain.unshift(cur);
    }
    if (chain.length) {
      html += `<div class="breadcrumb">`;
      chain.forEach((c, i) => {
        html += `<button type="button" data-jump="${c.id}">${escapeHtml(truncate(c.name, 18))}</button>`;
        html += `<span class="arrow">›</span>`;
      });
      html += `<span style="align-self:center;color:var(--text-dim)">${escapeHtml(truncate(s.name, 18))}</span>`;
      html += `</div>`;
    }

    html += block("Input", formatJsonish(s.input));
    if (s.endTime != null) {
      html += block("Output", formatJsonish(s.output));
    }
    if (s.error) {
      html += `<div class="insp-block"><span class="label">Error</span><div class="insp-pre err">${escapeHtml(
        s.error.type ? s.error.type + ": " + s.error.message : s.error.message || JSON.stringify(s.error)
      )}${s.error.traceback ? "\n\n" + escapeHtml(s.error.traceback) : ""}</div></div>`;
    }
    if (s.metadata && Object.keys(s.metadata).length) {
      html += block("Metadata", formatJsonish(s.metadata));
    }

    dom.inspectorContent.innerHTML = html;
    for (const btn of dom.inspectorContent.querySelectorAll("[data-jump]")) {
      btn.addEventListener("click", () => selectSpan(btn.dataset.jump));
    }
  }

  function statBlock(label, value) {
    return `<div class="insp-stat"><div class="label">${escapeHtml(label)}</div><div class="v">${escapeHtml(value)}</div></div>`;
  }
  function block(label, content) {
    return `<div class="insp-block"><span class="label">${escapeHtml(label)}</span><div class="insp-pre">${content}</div></div>`;
  }
  function formatJsonish(v) {
    if (v === undefined) return `<span style="color:var(--text-faint)">— not recorded —</span>`;
    if (v === null) return "null";
    if (typeof v === "string") return escapeHtml(v);
    try {
      return escapeHtml(JSON.stringify(v, null, 2));
    } catch {
      return escapeHtml(String(v));
    }
  }

  // ---------------------------------------------------------------------
  // playback / scrubbing
  // ---------------------------------------------------------------------

  function setCurrentTime(t) {
    const trace = state.trace;
    t = Math.min(trace.traceEnd, Math.max(trace.traceStart, t));
    state.currentTime = t;

    const span = trace.traceEnd - trace.traceStart || 1;
    const frac = (t - trace.traceStart) / span;

    dom.scrubberFill.style.width = frac * 100 + "%";
    dom.scrubberHandle.style.left = frac * 100 + "%";
    dom.timeReadout.textContent = `${ENGINE.fmtRelTime(t - trace.traceStart)} / ${ENGINE.fmtRelTime(span)}`;

    updatePlayheadPosition();

    const active = new Set(ENGINE.activeAt(trace, t));
    for (const [id] of trace.spans) {
      const rect = document.getElementById("span-" + id);
      if (!rect) continue;
      const s = trace.spans.get(id);
      const notYet = s.startTime != null && s.startTime > t;
      rect.classList.toggle("not-yet", notYet);
      rect.classList.toggle("active-now", active.has(id));
    }
  }

  function updatePlayheadPosition() {
    const playhead = document.getElementById("playhead");
    if (!playhead || !state.layout) return;
    const x = LEFT_MARGIN + state.layout.xOf(state.currentTime);
    playhead.setAttribute("x1", x);
    playhead.setAttribute("x2", x);
  }

  function stepForward() {
    pausePlay();
    const boundary = state.trace.timeline.find((b) => b.t > state.currentTime + 0.001);
    if (!boundary) {
      setCurrentTime(state.trace.traceEnd);
      return;
    }
    setCurrentTime(boundary.t);
    selectSpan(boundary.spanId);
    scrollSpanIntoView(boundary.spanId);
  }

  function stepBackward() {
    pausePlay();
    const list = state.trace.timeline;
    let chosen = null;
    for (const b of list) {
      if (b.t < state.currentTime - 0.001) chosen = b;
      else break;
    }
    if (!chosen) {
      setCurrentTime(state.trace.traceStart);
      return;
    }
    setCurrentTime(chosen.t);
    selectSpan(chosen.spanId);
    scrollSpanIntoView(chosen.spanId);
  }

  function scrollSpanIntoView(id) {
    const rect = document.getElementById("span-" + id);
    if (rect && rect.scrollIntoView) {
      rect.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  function playLoop(now) {
    if (!state.playing) return;
    const trace = state.trace;
    const totalSpan = trace.traceEnd - trace.traceStart || 1;
    const rate = (totalSpan / COMPRESSED_PLAY_MS) * state.speed;
    const elapsedWall = now - state.playWallStart;
    let t = state.playTimeStart + elapsedWall * rate;
    if (t >= trace.traceEnd) {
      t = trace.traceEnd;
      setCurrentTime(t);
      pausePlay();
      return;
    }
    setCurrentTime(t);
    state.playRafId = requestAnimationFrame(playLoop);
  }

  function startPlay() {
    if (!state.trace) return;
    if (state.currentTime >= state.trace.traceEnd) {
      state.currentTime = state.trace.traceStart;
    }
    state.playing = true;
    state.playWallStart = performance.now();
    state.playTimeStart = state.currentTime;
    dom.playBtn.textContent = "⏸";
    dom.playBtn.setAttribute("aria-label", "Pause");
    state.playRafId = requestAnimationFrame(playLoop);
  }

  function pausePlay() {
    state.playing = false;
    dom.playBtn.textContent = "▶";
    dom.playBtn.setAttribute("aria-label", "Play");
    if (state.playRafId) cancelAnimationFrame(state.playRafId);
  }

  function togglePlay() {
    if (state.playing) pausePlay();
    else startPlay();
  }

  // -- custom scrubber drag --------------------------------------------

  function timeFromClientX(clientX) {
    const rect = dom.scrubberTrack.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const trace = state.trace;
    return trace.traceStart + frac * (trace.traceEnd - trace.traceStart);
  }

  dom.scrubberTrack.addEventListener("pointerdown", (e) => {
    if (!state.trace) return;
    pausePlay();
    state.dragging = true;
    setCurrentTime(timeFromClientX(e.clientX));
    dom.scrubberTrack.setPointerCapture(e.pointerId);
  });
  dom.scrubberTrack.addEventListener("pointermove", (e) => {
    if (!state.dragging) return;
    setCurrentTime(timeFromClientX(e.clientX));
  });
  dom.scrubberTrack.addEventListener("pointerup", () => {
    state.dragging = false;
  });

  function renderErrorTicks() {
    for (const tick of dom.scrubberTrack.querySelectorAll(".err-tick")) tick.remove();
    if (!state.trace) return;
    const trace = state.trace;
    const span = trace.traceEnd - trace.traceStart || 1;
    for (const id of trace.errorSpanIds) {
      const s = trace.spans.get(id);
      if (s.startTime == null) continue;
      const frac = (s.startTime - trace.traceStart) / span;
      const tick = document.createElement("div");
      tick.className = "err-tick";
      tick.style.left = frac * 100 + "%";
      tick.title = `${s.name} — error`;
      tick.addEventListener("click", (e) => {
        e.stopPropagation();
        pausePlay();
        setCurrentTime(s.startTime);
        selectSpan(id);
      });
      dom.scrubberTrack.appendChild(tick);
    }
  }

  dom.playBtn.addEventListener("click", togglePlay);
  dom.stepFwdBtn.addEventListener("click", stepForward);
  dom.stepBackBtn.addEventListener("click", stepBackward);
  dom.speedSelect.addEventListener("change", () => {
    state.speed = parseFloat(dom.speedSelect.value);
  });

  document.addEventListener("keydown", (e) => {
    if (!state.trace) return;
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.code === "Space") { e.preventDefault(); togglePlay(); }
    else if (e.code === "ArrowRight") { e.preventDefault(); stepForward(); }
    else if (e.code === "ArrowLeft") { e.preventDefault(); stepBackward(); }
    else if (e.key === "/") { e.preventDefault(); dom.searchInput.focus(); }
  });

  // ---------------------------------------------------------------------
  // loading UI wiring
  // ---------------------------------------------------------------------

  function openFilePicker() { dom.fileInput.click(); }
  dom.loadBtn.addEventListener("click", openFilePicker);
  dom.loadBtnEmpty.addEventListener("click", openFilePicker);

  dom.fileInput.addEventListener("change", () => {
    const file = dom.fileInput.files && dom.fileInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadTraceText(String(reader.result), file.name);
    reader.onerror = () => showParseError(`Could not read ${file.name}: ${reader.error}`);
    reader.readAsText(file);
    dom.fileInput.value = "";
  });

  dom.sampleBtn.addEventListener("click", () => {
    const willOpen = dom.sampleMenu.classList.contains("hidden");
    dom.sampleMenu.classList.toggle("hidden");
    dom.sampleBtn.setAttribute("aria-expanded", String(willOpen));
  });
  document.addEventListener("click", (e) => {
    if (!dom.sampleMenu.contains(e.target) && e.target !== dom.sampleBtn) {
      dom.sampleMenu.classList.add("hidden");
      dom.sampleBtn.setAttribute("aria-expanded", "false");
    }
  });

  function loadSample(name) {
    const text = SAMPLES[name];
    if (!text) return;
    loadTraceText(text, name + " sample");
    dom.sampleMenu.classList.add("hidden");
  }
  document.querySelectorAll("[data-sample]").forEach((elm) => {
    elm.addEventListener("click", () => loadSample(elm.dataset.sample));
  });

  // -- drag & drop --------------------------------------------------------

  let dragCounter = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
    dragCounter++;
    dom.dropOverlay.classList.add("show");
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("dragleave", () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) dom.dropOverlay.classList.remove("show");
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragCounter = 0;
    dom.dropOverlay.classList.remove("show");
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadTraceText(String(reader.result), file.name);
    reader.onerror = () => showParseError(`Could not read ${file.name}: ${reader.error}`);
    reader.readAsText(file);
  });

  // -- resize --------------------------------------------------------------

  let resizeRaf = null;
  new ResizeObserver(() => {
    if (!state.trace) return;
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      recomputeLayoutAndRender();
      // renderTimeline() rebuilds every span node from scratch (picking up
      // the current selection/filter state), but the not-yet/active-now
      // classes are only set by setCurrentTime — reapply it so a resize
      // mid-playback or mid-scrub doesn't visually reset the reveal.
      setCurrentTime(state.currentTime);
    });
  }).observe(dom.scope);

  // -- boot: ?trace=<url> query param (used by the CLI's local server) -----

  (function boot() {
    const params = new URLSearchParams(window.location.search);
    const traceUrl = params.get("trace");
    if (traceUrl) {
      fetch(traceUrl)
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.text();
        })
        .then((text) => loadTraceText(text, traceUrl))
        .catch((err) => {
          showParseError(`Could not load "${traceUrl}": ${err.message}. Use the file picker or drag a file in instead.`);
        });
    }
  })();
})();
