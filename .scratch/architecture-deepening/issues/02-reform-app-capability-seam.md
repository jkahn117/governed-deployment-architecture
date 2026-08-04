# 02 — Re-form the App capability seam

**What to build:** Make App template capability declarations drive provisioning, grant construction, binding translation, and capability-specific follow-up work through one capability seam while keeping kind-specific variation internal.

**Blocked by:** None — can start immediately.

**Status:** completed

- [x] Promotion consumes declared capabilities without receiving a separate adapter for each capability kind.
- [x] D1 and AI Gateway capabilities retain their existing provisioning, grant, and binding behavior through the shared seam.
- [x] D1 migration follow-up remains correctly sequenced after provisioning.
- [x] Table-driven tests prove that supported capability kinds produce the expected grants, bindings, and follow-up work.
