# 05 — Give the operation catalog leverage

**What to build:** Make the operation catalog the shared source of operation identity and request and response validation for the HTTP, MCP, and dashboard adapters, while retaining dashboard action modules where invocation behavior needs them.

**Blocked by:** None — can start immediately.

**Status:** completed

- [x] HTTP and MCP adapters derive operation identity and validation from catalog declarations rather than repeating operation knowledge.
- [x] Dashboard invocation uses catalog-derived operation identity and validates responses instead of relying on unchecked casts.
- [x] Invalid requests and invalid responses fail consistently at the adapter seam.
- [x] Tests demonstrate that changing one catalog declaration is reflected by all three adapters.
