"""
`agenttrace-view some_trace.jsonl`

Spins up a throwaway local HTTP server (so the browser's fetch() isn't
blocked by file:// CORS restrictions), copies the single-file viewer next
to a copy of the trace, and opens it in the default browser pointed at
`?trace=<file>`.

The viewer also works with zero tooling — just open viewer/index.html
directly and use the "Load trace file" button — this CLI is a convenience
wrapper, not a requirement.
"""

from __future__ import annotations

import argparse
import http.server
import os
import shutil
import socketserver
import sys
import tempfile
import threading
import webbrowser


def main() -> None:
    parser = argparse.ArgumentParser(prog="agenttrace-view", description="Replay an agenttrace .jsonl session in the browser.")
    parser.add_argument("trace", help="Path to a trace .jsonl file")
    parser.add_argument("--port", type=int, default=0, help="Port to serve on (default: pick a free one)")
    parser.add_argument("--no-open", action="store_true", help="Print the URL instead of opening a browser")
    args = parser.parse_args()

    trace_path = os.path.abspath(args.trace)
    if not os.path.isfile(trace_path):
        print(f"error: no such file: {trace_path}", file=sys.stderr)
        sys.exit(1)

    viewer_src = os.path.join(os.path.dirname(__file__), "..", "viewer", "index.html")
    viewer_src = os.path.abspath(viewer_src)
    if not os.path.isfile(viewer_src):
        # installed-package layout (pip install from a wheel/sdist): the
        # repo-root viewer/ directory isn't shipped, but a bundled copy
        # travels inside the package itself. See tools/build_viewer.py.
        viewer_src = os.path.join(os.path.dirname(__file__), "_viewer_index.html")
    if not os.path.isfile(viewer_src):
        print("error: could not locate the viewer's index.html (looked next to the repo and inside the package)", file=sys.stderr)
        sys.exit(1)

    serve_dir = tempfile.mkdtemp(prefix="agenttrace_")
    shutil.copy(viewer_src, os.path.join(serve_dir, "index.html"))
    trace_name = os.path.basename(trace_path)
    shutil.copy(trace_path, os.path.join(serve_dir, trace_name))

    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=serve_dir, **kw)
    httpd = socketserver.TCPServer(("127.0.0.1", args.port), handler)
    port = httpd.server_address[1]
    url = f"http://127.0.0.1:{port}/index.html?trace={trace_name}"

    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    print(f"Serving replay UI at {url}")
    print("Press Ctrl+C to stop.")
    if not args.no_open:
        webbrowser.open(url)

    try:
        thread.join()
    except KeyboardInterrupt:
        httpd.shutdown()


if __name__ == "__main__":
    main()
