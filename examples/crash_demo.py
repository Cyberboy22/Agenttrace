"""
Demonstrates the whole reason this project exists: a session that dies
mid-call still leaves behind a trace you can forensically reconstruct.

This script deliberately never calls tracer.close(), and one span
(tech_specialist's "query_logs" call) is started and then simply
abandoned — exactly what's left on disk when a real process gets OOM
killed, SIGKILL'd, or panics mid-await. Open the result in the viewer and
the abandoned span shows up clearly as "never returned", which is usually
the first clue to what actually went wrong.

Run: python examples/crash_demo.py
Then: agenttrace-view trace_crash_demo.jsonl
"""

import threading
import time

from agenttrace import SpanType, Tracer


def router_step(tracer: Tracer):
    with tracer.agent("router"):
        with tracer.tool_call(
            "classify_ticket",
            input={"ticket_id": "T-4821", "text": "Payment failed and now I can't access my dashboard"},
        ) as s:
            time.sleep(0.05)
            s.output = {"category": "billing+technical", "confidence": 0.81}

        with tracer.llm_call("triage_reasoning", input={"prompt": "classify and route ticket T-4821"}) as s:
            time.sleep(0.08)
            s.output = "Touches both billing (declined card) and technical (dashboard access) — route to both."


def billing_step(tracer: Tracer):
    with tracer.agent("billing_specialist"):
        with tracer.tool_call("lookup_account", input={"account_id": "acct_9F21"}) as s:
            time.sleep(0.12)
            s.output = {"plan": "pro", "last_payment_status": "declined", "card_last4": "4242"}

        with tracer.llm_call("draft_response", input={"prompt": "draft reply re: declined card"}) as s:
            time.sleep(0.15)
            s.output = "Hi — your card ending 4242 was declined on renewal; here's how to update it..."


def tech_step(tracer: Tracer):
    with tracer.agent("tech_specialist"):
        try:
            with tracer.tool_call("check_status", input={"service": "dashboard-api"}):
                time.sleep(0.07)
                raise TimeoutError("dashboard-api health check timed out after 5s")
        except TimeoutError:
            pass  # recorded as an ERROR span automatically; specialist falls back to logs

        # This call is the one that never comes back. In a real crash the
        # process dies somewhere inside here — we simulate that by simply
        # never calling tracer.end_span() for it.
        tracer.start_span(
            "query_logs",
            type=SpanType.TOOL_CALL,
            input={"service": "payments-api", "window": "1h"},
            agent_id="tech_specialist",
            agent_name="tech_specialist",
        )
        time.sleep(0.2)
        # <-- process killed here. Nothing below this line ever executes,
        # including the end_span call and tracer.close().
        return


def main():
    tracer = Tracer(session_name="support-triage-run-482", output="trace_crash_demo.jsonl")

    router_step(tracer)

    t1 = threading.Thread(target=billing_step, args=(tracer,))
    t2 = threading.Thread(target=tech_step, args=(tracer,))
    t1.start()
    t2.start()
    t1.join()
    t2.join()

    # tracer.close() intentionally omitted — see module docstring.
    print("wrote trace_crash_demo.jsonl (deliberately unclosed, simulating a crash)")


if __name__ == "__main__":
    main()
