# 01 — Collapse Build Attempt transitions

**What to build:** Make each named Build Attempt transition persist its complete durable state and stable event identity through one transition seam, then refresh the transient Build Session from that durable truth.

**Blocked by:** None — can start immediately.

**Status:** completed

- [x] Queueing, running, preview-ready, failed, and promoted transitions use the same transition seam without callers coordinating persistence and live-state ordering.
- [x] Durable Build Attempt state and its event are written before the transient Build Session is refreshed.
- [x] Repeating a transition preserves event identity and does not append a duplicate event.
- [x] Tests inject durable and transient adapter failures and verify the resulting ordering and retry behavior.
