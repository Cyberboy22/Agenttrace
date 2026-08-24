const http = require("http");
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = __dirname;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const indexHtml = fs.readFileSync(path.join(ROOT, "viewer", "index.html"));
  const traceJsonl = fs.readFileSync(path.join(ROOT, "trace_demo.jsonl"));

  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(indexHtml);
    } else if (req.url.startsWith("/trace_demo.jsonl")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(traceJsonl);
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/index.html?trace=trace_demo.jsonl`;
  console.log("test server listening at", url);

  const dom = new JSDOM(indexHtml, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url,
    beforeParse(window) {
      window.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      // jsdom has no window.fetch; Node itself does (undici-backed) — wire
      // it through so the app's `?trace=` boot path (which calls
      // window.fetch) behaves exactly as it would in a real browser.
      // Node's fetch, unlike a browser's, has no notion of "the current
      // page" and can't resolve a relative URL on its own, so resolve
      // against window.location first.
      window.fetch = (input, init) => {
        const resolved = typeof input === "string" ? new URL(input, window.location.href).href : input;
        return fetch(resolved, init);
      };
    },
  });

  await sleep(400); // let the boot() IIFE's fetch().then() chain resolve

  const document = dom.window.document;
  const mainHidden = document.getElementById("main").classList.contains("hidden");
  const spanCount = document.querySelectorAll(".span-rect").length;
  const meta = document.getElementById("sessionMeta").textContent;

  server.close();

  console.log("main hidden?", mainHidden);
  console.log("span rects rendered:", spanCount);
  console.log("session meta:", meta);

  if (mainHidden) throw new Error("FAIL: main is still hidden — ?trace= boot path did not load the trace");
  if (spanCount === 0) throw new Error("FAIL: no spans rendered from the fetched trace");
  if (!meta.includes("research-crew-demo")) throw new Error("FAIL: wrong/missing session name");

  console.log("\nPASS — full CLI flow verified: real HTTP server -> ?trace= query param -> fetch() -> rendered trace");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
