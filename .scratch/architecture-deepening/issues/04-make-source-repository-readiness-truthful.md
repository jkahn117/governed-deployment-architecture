# 04 — Make Source Repository readiness truthful

**What to build:** Make Source Repository readiness mean that durable repository coordinates and required Git push event wiring are both confirmed, while preserving a visible retry path when event wiring fails.

**Blocked by:** None — can start immediately.

**Status:** completed

- [x] Preparation reports ready only after repository coordinates are durable and the Git push subscription is confirmed.
- [x] A subscription failure is not suppressed or reported as ready and leaves preparation retryable.
- [x] Retrying preparation reuses durable repository facts and completes missing event wiring without creating conflicting coordinates.
- [x] Tests cover successful preparation, subscription failure, and successful retry in alignment with ADR-0004.
