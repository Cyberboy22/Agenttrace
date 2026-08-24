"""
Minimal example with no framework at all — this is the API you reach for
if you're not on LangGraph or CrewAI, or you just want to instrument one
weird corner of your own orchestration code by hand.

Run: python examples/generic_example.py
Then: agenttrace-view trace_generic.jsonl
"""

import random
import time

from agenttrace import Tracer


def search_web(query: str) -> list:
    time.sleep(0.05)
    return [f"result about {query} #1", f"result about {query} #2"]


def call_llm(prompt: str) -> str:
    time.sleep(0.1)
    return f"(model reply to: {prompt[:40]}...)"


def main():
    tracer = Tracer(session_name="generic-demo", output="trace_generic.jsonl")

    with tracer.agent("researcher"):
        with tracer.tool_call("search_web", input={"query": "agent tracing tools"}) as s:
            results = search_web("agent tracing tools")
            s.output = results

        with tracer.llm_call("summarize", input={"prompt": str(results)}) as s:
            summary = call_llm(str(results))
            s.output = summary

    with tracer.agent("writer"):
        with tracer.tool_call("draft_section", input={"topic": "intro"}) as s:
            if random.random() < 0.0:  # deterministic for the demo
                raise RuntimeError("unreachable")
            s.output = "Draft intro paragraph based on: " + summary

    tracer.close()
    print("wrote trace_generic.jsonl")


if __name__ == "__main__":
    main()
