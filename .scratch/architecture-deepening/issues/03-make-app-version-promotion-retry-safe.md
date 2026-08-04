# 03 — Make App Version promotion retry-safe

**What to build:** Make one Build Attempt own one durable promotion result so Workflow retries preserve promotion identities and continue from the first incomplete stage instead of repeating completed governed side effects.

**Blocked by:** 01 — Collapse Build Attempt transitions; 02 — Re-form the App capability seam.

**Status:** completed

- [x] A Build Attempt retains stable Policy Decision, App Version, and Deployment identities across promotion retries.
- [x] Promotion records durable progress through policy, App Version creation, capability preparation, migrations, deployment, and terminal completion.
- [x] A retry returns the prior outcome when promotion is complete and resumes only the first incomplete stage otherwise.
- [x] Audit facts remain durable before the governed side effects they authorize.
- [x] Tests interrupt promotion after every durable stage and verify that completed stages and their externally visible effects are not duplicated.
