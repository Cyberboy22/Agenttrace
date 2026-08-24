"""
A richer, fully-successful multi-agent trace: one coordinator agent that
runs first, three specialist agents running concurrently on real threads
(so this is genuine interleaved concurrency, not simulated), and nested
tool/LLM calls several levels deep.

This is the trace the viewer ships with as its built-in sample.

Run: python examples/multi_agent_demo.py
Then: agenttrace-view trace_demo.jsonl
"""

import random
import threading
import time

from agenttrace import Tracer

random.seed(7)


def jitter(base: float) -> float:
    return base + random.uniform(-0.02, 0.05)


def coordinator_plan(tracer: Tracer):
    with tracer.agent("coordinator"):
        with tracer.llm_call("plan_research", input={"prompt": "Break down: 'How do open-source agent frameworks handle observability?'"}) as s:
            time.sleep(jitter(0.15))
            s.output = (
                "Plan: (1) web_researcher surveys LangGraph/CrewAI/AutoGen docs, "
                "(2) data_analyst pulls GitHub star/issue trends, "
                "(3) fact_checker verifies specific version claims."
            )


def web_researcher(tracer: Tracer):
    with tracer.agent("web_researcher"):
        with tracer.tool_call("search_web", input={"query": "LangGraph observability callbacks"}) as s:
            time.sleep(jitter(0.18))
            s.output = [
                {"title": "LangGraph docs: Streaming & callbacks", "url": "https://langchain-ai.github.io/langgraph/"},
                {"title": "LangSmith tracing overview", "url": "https://docs.smith.langchain.com/"},
            ]
        with tracer.tool_call("fetch_page", input={"url": "https://langchain-ai.github.io/langgraph/"}) as s:
            time.sleep(jitter(0.22))
            s.output = {"chars_fetched": 18422, "status": 200}
        with tracer.llm_call("summarize_findings", input={"prompt": "summarize LangGraph observability approach"}) as s:
            time.sleep(jitter(0.2))
            s.output = "LangGraph reuses LangChain's callback system; nodes emit on_chain_* events."


def data_analyst(tracer: Tracer):
    with tracer.agent("data_analyst"):
        with tracer.tool_call("query_github_api", input={"repo": "langchain-ai/langgraph", "metric": "stars_over_time"}) as s:
            time.sleep(jitter(0.25))
            s.output = {"stars": 9800, "30d_growth_pct": 6.4}
        with tracer.tool_call("query_github_api", input={"repo": "crewAIInc/crewAI", "metric": "stars_over_time"}) as s:
            time.sleep(jitter(0.2))
            s.output = {"stars": 25100, "30d_growth_pct": 4.1}
        with tracer.tool_call("compute_trend", input={"series": "combined"}) as s:
            time.sleep(jitter(0.06))
            s.output = {"trend": "both growing, CrewAI larger absolute base"}


def fact_checker(tracer: Tracer):
    with tracer.agent("fact_checker"):
        with tracer.tool_call("search_web", input={"query": "CrewAI step_callback version changelog"}) as s:
            time.sleep(jitter(0.16))
            s.output = [{"title": "CrewAI changelog", "url": "https://github.com/crewAIInc/crewAI/releases"}]
        with tracer.llm_call("verify_claim", input={"claim": "CrewAI step_callback receives AgentAction/AgentFinish objects"}) as s:
            time.sleep(jitter(0.12))
            s.output = {"verdict": "mostly_true", "note": "shape has varied across releases; adapters should be defensive"}


def coordinator_synthesize(tracer: Tracer, notes: list):
    with tracer.agent("coordinator"):
        with tracer.llm_call("synthesize_report", input={"notes": notes}) as s:
            time.sleep(jitter(0.2))
            s.output = "Final report: all three frameworks are instrumentable via callback/step hooks; CrewAI's are the least standardized."


def main():
    tracer = Tracer(session_name="research-crew-demo", output="trace_demo.jsonl")

    coordinator_plan(tracer)

    threads = [
        threading.Thread(target=web_researcher, args=(tracer,)),
        threading.Thread(target=data_analyst, args=(tracer,)),
        threading.Thread(target=fact_checker, args=(tracer,)),
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    coordinator_synthesize(tracer, notes=["see specialist spans above"])

    tracer.close()
    print("wrote trace_demo.jsonl")


if __name__ == "__main__":
    main()
