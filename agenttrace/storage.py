"""
Append-only JSONL storage.

Why JSONL and not e.g. sqlite or a single JSON document: a session that's
mid-crash is exactly the session you most want to be able to replay, and a
single JSON document is either fully valid or fully corrupt. JSONL degrades
gracefully — every line written before the crash is still a complete,
parseable event, so `agenttrace-view crashed_run.jsonl` still works.

Each line is one event dict as produced by Span.to_start_event() /
Span.to_end_event(), plus a small number of session-level events
(session_start / session_end) written by the Tracer.
"""

from __future__ import annotations

import json
import os
import threading
from typing import Iterable, Iterator, TextIO


class JsonlWriter:
    """Thread-safe append-only writer. Flushes on every write so a killed
    process (SIGKILL, OOM, power loss) loses at most the in-flight line.
    """

    def __init__(self, path: str):
        self.path = path
        directory = os.path.dirname(os.path.abspath(path))
        if directory:
            os.makedirs(directory, exist_ok=True)
        self._lock = threading.Lock()
        self._fh: TextIO = open(path, "a", encoding="utf-8")

    def write(self, event: dict) -> None:
        line = json.dumps(event, default=str)
        with self._lock:
            self._fh.write(line + "\n")
            self._fh.flush()
            os.fsync(self._fh.fileno())

    def close(self) -> None:
        with self._lock:
            if not self._fh.closed:
                self._fh.close()

    def __enter__(self) -> "JsonlWriter":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def read_events(path: str) -> Iterator[dict]:
    """Yields every well-formed event in a trace file, in file order.
    Silently skips a trailing truncated line (the one being written when a
    process died) rather than raising, since that's the expected shape of
    a crashed session's trace.
    """
    with open(path, "r", encoding="utf-8") as fh:
        lines = fh.readlines()

    for i, line in enumerate(lines):
        line = line.strip()
        if not line:
            continue
        try:
            yield json.loads(line)
        except json.JSONDecodeError:
            if i == len(lines) - 1:
                continue  # truncated last line — expected on a crash
            raise


def write_events(path: str, events: Iterable[dict]) -> None:
    """Convenience for scripts (e.g. example generators) that build a full
    event list up front rather than streaming it live.
    """
    directory = os.path.dirname(os.path.abspath(path))
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        for event in events:
            fh.write(json.dumps(event, default=str) + "\n")
