#!/usr/bin/env python3
"""
Assembles the single-file viewer/index.html from its source pieces:

  viewer/index.template.html  — markup + CSS (hand-edited)
  viewer/engine.js            — pure parsing/layout logic (hand-edited, also
                                 loaded directly by viewer/engine.test.js)
  viewer/app.js                — DOM rendering + interaction (hand-edited)
  trace_demo.jsonl             — embedded as SAMPLES.demo
  trace_crash_demo.jsonl       — embedded as SAMPLES.crash

Run this after editing any of the source pieces, then re-run
smoke_test.js and engine.test.js before shipping. viewer/index.html
itself is generated output — don't hand-edit it directly, edit
index.template.html instead.
"""

import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
VIEWER = ROOT / "viewer"


def main():
    template = (VIEWER / "index.template.html").read_text(encoding="utf-8")
    engine_js = (VIEWER / "engine.js").read_text(encoding="utf-8")
    app_js = (VIEWER / "app.js").read_text(encoding="utf-8")
    demo_trace = (ROOT / "trace_demo.jsonl").read_text(encoding="utf-8")
    crash_trace = (ROOT / "trace_crash_demo.jsonl").read_text(encoding="utf-8")

    samples_js = (
        "const SAMPLES = {\n"
        "  demo: " + json.dumps(demo_trace) + ",\n"
        "  crash: " + json.dumps(crash_trace) + "\n"
        "};\n"
    )

    script_block = (
        "<script>\n"
        "/* ===== engine.js (pure parsing/layout logic) ===== */\n"
        + engine_js
        + "\n\n/* ===== built-in sample traces ===== */\n"
        + samples_js
        + "\n/* ===== app.js (DOM rendering + interaction) ===== */\n"
        + app_js
        + "\n</script>\n"
    )

    marker = "</body>\n</html>"
    assert template.count(marker) == 1, "expected exactly one closing </body></html> in the template"
    out = template.replace(marker, script_block + "</body>\n</html>")

    (VIEWER / "index.html").write_text(out, encoding="utf-8")
    print(f"wrote {VIEWER / 'index.html'} ({len(out):,} bytes)")

    # Also bundle a copy inside the installable package itself, so
    # `pip install agenttrace` (a wheel/sdist, which doesn't include the
    # repo-root viewer/ directory) still ships something agenttrace-view
    # can find and serve. See agenttrace/cli.py's fallback lookup.
    bundled = ROOT / "agenttrace" / "_viewer_index.html"
    bundled.write_text(out, encoding="utf-8")
    print(f"wrote {bundled} ({len(out):,} bytes)")


if __name__ == "__main__":
    main()
