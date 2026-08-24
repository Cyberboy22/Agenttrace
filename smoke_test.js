const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const html = fs.readFileSync(path.join(__dirname, "viewer", "index.html"), "utf8");

let passed = 0;
let failed = 0;
async function check(desc, fn) {
  try {
    await fn();
    passed++;
    console.log("ok -", desc);
  } catch (err) {
    failed++;
    console.error("FAIL -", desc);
    console.error("      ", err.message);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    resources: undefined, // do NOT fetch external stylesheets/fonts over the network
    url: "http://localhost/index.html",
    beforeParse(window) {
      // jsdom doesn't implement ResizeObserver; stub it so app.js's
      // top-level `new ResizeObserver(...)` doesn't throw and halt the
      // rest of the script. Real browsers all support it natively.
      window.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
    },
  });

  const { window } = dom;
  const document = window.document;

  // let the inline <script> finish executing (it's synchronous, but give
  // a tick for anything scheduled via setTimeout/rAF during boot)
  await sleep(50);

  await check("app boots without throwing: empty state visible, main hidden", () => {
    if (document.getElementById("emptyState").classList.contains("hidden")) {
      throw new Error("empty state should be visible before any trace is loaded");
    }
    if (!document.getElementById("main").classList.contains("hidden")) {
      throw new Error("main should be hidden before any trace is loaded");
    }
  });

  await check("ENGINE and SAMPLES are exposed with expected shape", () => {
    if (typeof window.ENGINE === "undefined" && typeof window.eval("typeof ENGINE") === "undefined") {
      // ENGINE is declared with `const` at top-level script scope, which in
      // a classic (non-module) script attaches to the realm's global
      // lexical scope but NOT as a `window` property — confirm via eval
      // instead of a window property lookup.
    }
    const engineType = window.eval("typeof ENGINE");
    const samplesType = window.eval("typeof SAMPLES");
    if (engineType !== "object") throw new Error("ENGINE not defined in page scope, got " + engineType);
    if (samplesType !== "object") throw new Error("SAMPLES not defined in page scope, got " + samplesType);
    const demoLen = window.eval("SAMPLES.demo.length");
    const crashLen = window.eval("SAMPLES.crash.length");
    if (!(demoLen > 100)) throw new Error("SAMPLES.demo looks empty");
    if (!(crashLen > 100)) throw new Error("SAMPLES.crash looks empty");
  });

  // ---- load the happy-path sample by clicking the empty-state sample card --
  const demoCard = document.querySelector('.sample-card[data-sample="demo"]');
  demoCard.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await sleep(20);

  await check("clicking the demo sample card loads it: main visible, empty state hidden", () => {
    if (!document.getElementById("emptyState").classList.contains("hidden")) {
      throw new Error("empty state should now be hidden");
    }
    if (document.getElementById("main").classList.contains("hidden")) {
      throw new Error("main should now be visible");
    }
  });

  await check("session meta shows the right session name and agent/span/error counts", () => {
    const meta = document.getElementById("sessionMeta").textContent;
    if (!meta.includes("research-crew-demo")) throw new Error("session name missing from meta: " + meta);
    if (!meta.includes("4 agents")) throw new Error("expected '4 agents' in meta: " + meta);
    if (!meta.includes("0 errors")) throw new Error("expected '0 errors' in meta: " + meta);
    if (meta.includes("did not close cleanly")) throw new Error("happy-path trace should not show the crash pill");
  });

  await check("legend renders one entry per agent lane", () => {
    const items = document.querySelectorAll("#legend li");
    if (items.length !== 4) throw new Error("expected 4 legend entries, got " + items.length);
  });

  let spanRects;
  await check("timeline renders one .span-rect per span in the trace", () => {
    spanRects = document.querySelectorAll(".span-rect");
    // computed directly from the engine for cross-check
    const engineCount = window.eval(`
      (function() {
        const { events } = ENGINE.parseTraceText(SAMPLES.demo);
        const trace = ENGINE.buildTrace(events);
        return trace.spans.size;
      })()
    `);
    if (spanRects.length !== engineCount) {
      throw new Error(`DOM has ${spanRects.length} span rects but engine says ${engineCount} spans`);
    }
    if (spanRects.length === 0) throw new Error("no span rects rendered at all");
  });

  await check("clicking a span rect selects it and populates the inspector", () => {
    const first = spanRects[0];
    first.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    if (!first.classList.contains("selected")) throw new Error("clicked rect did not get 'selected' class");
    const content = document.getElementById("inspectorContent");
    if (content.classList.contains("hidden")) throw new Error("inspector content should be visible after selection");
    const title = document.querySelector(".insp-title");
    if (!title || !title.textContent.trim()) throw new Error("inspector title is empty");
  });

  await check("search filter dims non-matching spans without removing them", () => {
    const searchInput = document.getElementById("searchInput");
    searchInput.value = "search_web";
    searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    return sleep(150).then(() => {
      const rects = Array.from(document.querySelectorAll(".span-rect"));
      const dimmed = rects.filter((r) => r.classList.contains("dimmed"));
      const notDimmed = rects.filter((r) => !r.classList.contains("dimmed"));
      if (dimmed.length === 0) throw new Error("expected some spans to be dimmed by the search filter");
      if (notDimmed.length === 0) throw new Error("expected at least one span (search_web) to remain undimmed");
      if (rects.length !== spanRects.length) throw new Error("filtering should not remove DOM nodes, only dim them");
      // reset for subsequent checks
      searchInput.value = "";
      searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
      return sleep(150);
    });
  });

  await check("step-forward moves the playhead and auto-selects the next span", () => {
    document.getElementById("stepBackBtn").click(); // ensure a known-ish state isn't required; just exercise it
    const before = document.getElementById("scrubberHandle").style.left;
    document.getElementById("stepFwdBtn").click();
    const after = document.getElementById("scrubberHandle").style.left;
    if (before === after) throw new Error("scrubber position did not change after stepping forward");
    const selected = document.querySelector(".span-rect.selected");
    if (!selected) throw new Error("stepping forward should select a span");
  });

  await check("play button starts a running replay and advances current time", async () => {
    // scrub to the start first so play has somewhere to go
    document.getElementById("stepBackBtn").click();
    for (let i = 0; i < 40; i++) document.getElementById("stepBackBtn").click(); // walk back to the very start
    const before = document.getElementById("timeReadout").textContent;
    document.getElementById("playBtn").click();
    await sleep(300);
    const mid = document.getElementById("timeReadout").textContent;
    document.getElementById("playBtn").click(); // pause
    if (before === mid) throw new Error("time readout did not advance during playback");
    const playhead = document.getElementById("playhead");
    if (!playhead.getAttribute("x1")) throw new Error("playhead has no x1 position");
  });

  // ---- load the crash sample and verify forensic-specific rendering -------

  document.getElementById("sampleBtn").click();
  const crashItem = document.querySelector('#sampleMenu [data-sample="crash"]');
  crashItem.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await sleep(20);

  await check("crash sample shows the 'did not close cleanly' pill", () => {
    const meta = document.getElementById("sessionMeta").textContent;
    if (!meta.includes("did not close cleanly")) throw new Error("expected crash pill in meta: " + meta);
    if (!meta.includes("1 error")) throw new Error("expected exactly 1 error in meta: " + meta);
  });

  await check("crash sample shows the rail crash note naming the open span", () => {
    const note = document.getElementById("crashNote").textContent;
    if (!note.includes("query_logs")) throw new Error("crash note should name the open span: " + note);
    if (!note.includes("tech_specialist")) throw new Error("crash note should name the agent: " + note);
  });

  await check("the open span renders with a pulse-dot (never-returned indicator)", () => {
    const dots = document.querySelectorAll(".pulse-dot");
    if (dots.length !== 1) throw new Error("expected exactly one open-span pulse dot, got " + dots.length);
  });

  await check("selecting the open span shows the 'never completed' inspector note", () => {
    const rects = Array.from(document.querySelectorAll(".span-rect"));
    const openRect = rects.find((r) => r.classList.contains("status-running"));
    if (!openRect) throw new Error("no status-running span rect found");
    openRect.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    const note = document.querySelector(".insp-open-note");
    if (!note) throw new Error("expected .insp-open-note in the inspector for the open span");
  });

  await check("the error tick renders on the scrubber for the timed-out span", () => {
    const ticks = document.querySelectorAll(".err-tick");
    if (ticks.length !== 1) throw new Error("expected exactly one error tick, got " + ticks.length);
  });

  await check("clicking the error tick selects the errored span and shows its traceback", () => {
    const tick = document.querySelector(".err-tick");
    tick.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    const errBlock = document.querySelector(".insp-pre.err");
    if (!errBlock) throw new Error("expected an error block in the inspector");
    if (!errBlock.textContent.includes("TimeoutError")) throw new Error("expected TimeoutError in the error block");
    if (!errBlock.textContent.includes("Traceback")) throw new Error("expected a Python traceback in the error block");
  });

  await check("malformed file input surfaces a readable error instead of a blank screen", async () => {
    const fileInput = document.getElementById("fileInput");
    const garbageFile = new window.File(["this is not jsonl at all\nneither is this"], "garbage.txt", {
      type: "text/plain",
    });
    Object.defineProperty(fileInput, "files", { value: [garbageFile], configurable: true });
    fileInput.dispatchEvent(new window.Event("change", { bubbles: true }));
    await sleep(50); // FileReader.readAsText resolves asynchronously
    const errBox = document.getElementById("parseError");
    if (errBox.classList.contains("hidden")) throw new Error("parse error box should be visible for garbage input");
    if (!errBox.textContent.toLowerCase().includes("jsonl")) throw new Error("error message should mention the expected format");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
