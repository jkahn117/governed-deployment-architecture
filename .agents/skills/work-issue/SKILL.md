---
name: work-issue
description: Work a single GitLab issue end to end in this repo — resolve it, plan, branch, implement, verify, open a merge request, and report back on the issue. Use when the user points to a GitLab issue (number or URL) to start work on.
argument-hint: "Issue number or URL"
---

Drive one GitLab issue from start to a merge request. All issue writes go through
`glab` (the GitLab MCP integration is read-only for issues). Follow the repo
`AGENTS.md` files for code style, scope discipline, and verification. Work **one
issue at a time**.

## Express mode (direct-to-main)

For **trivial** issues (typo/doc tweak, one-line fix, comment change) you may skip
the branch + MR dance and commit straight to `main`, *only* when **all** hold:
- the change is tiny and obviously correct, with no behavior/contract change;
- it trips **none** of the `AGENTS.md` risk gates (infra/deploy/runtime, bindings,
  secrets, auth, billing, DB schema/migrations, destructive ops);
- verification is cheap and green (typecheck/targeted test as relevant);
- the user has not asked for review;
- **the user explicitly confirms the express path** for this issue — never assume
  it. Propose it, then wait for an OK before committing to `main`.

When in doubt, fall back to the full branch + MR loop. In express mode: still claim
the issue, commit with `Refs #<N>` (no closing keyword), push to `main`, then post
the RESULT comment and leave the issue open for the user to close.

## Environment

- Remote `origin` points to the project GitLab repository; `glab` must already be
  authenticated.
- Default branch is `main`. Work lands via **branch + MR**; the user reviews,
  merges, and closes the issue — never merge or close it yourself unless asked.
- Resolve the acting username once and reuse it:
  `ME=$(glab api user | python3 -c 'import sys,json;print(json.load(sys.stdin)["username"])')`

## Loop

### 1. Resolve the issue
- `glab issue view <N> --comments` and read its dependency references.
- **Read every comment on the issue**, especially the user's notes on
  implementation and discussion — they may refine scope, constrain the approach, or
  override the issue body. Factor them into the plan before starting.
- **Do not start** if the issue is labeled `artifacts-blocked` or `deferred`, or a
  referenced dependency issue is still open. Surface that and ask first.
- Apply the `AGENTS.md` risk gates: if the work touches infra/deploy/runtime
  config, bindings, secrets, auth posture, billing, DB schema/migrations, or
  destructive operations, confirm with the user before implementing.

### 2. Claim + plan
- Assign to yourself and mark in progress:
  `glab issue update <N> --assignee "$ME" --label in-progress`
- Post a **PLAN** comment (scope, approach, the verification you will run, and
  anything you are explicitly NOT doing): `glab issue note <N> -m "..."`.
- Mirror the plan to local todos for multi-step work.

### 3. Branch off fresh main
- `git fetch origin && git checkout main && git pull --ff-only`
- `git checkout -b <N>-<short-slug>`

### 4. Implement
- Minimum change for the issue. Follow `AGENTS.md` (TypeScript strict, double
  quotes, 2-space indent, comments on exported APIs / boundaries / prototype
  state). Clean up orphans you create; do not refactor unrelated code.

### 5. Verify (scope-appropriate)
- Typecheck + targeted tests + smoke for the affected packages
  (e.g. `pnpm --filter <pkg> run typecheck`, `... run test`, control-plane
  `run smoke`). Run repo-wide `pnpm run typecheck` if you added a package or
  changed shared contracts. State exactly what you ran and what was not verified.

### 6. Commit
- Conventional Commits, one-sentence summary. Reference the issue in the body with
  `Refs #<N>` — do **not** use a closing keyword (`Closes`/`Fixes`), because the
  user closes the issue after merge.
- **Attribution.** The commit author/pusher stays the human (their existing
  identity); mark agent involvement with a `Co-authored-by:` trailer as the last
  line(s) of the commit body, after a blank line:

  ```
  Refs #<N>

  Co-authored-by: opencode <agent@opencode.local>
  ```

  This keeps the human accountable for merged code while making agent involvement
  visible — no separate bot account or token is used in this project.
- Never stage `docs/session-handoff.md`; never commit secrets.

### 7. Open the MR (user merges)
- `git push -u origin <branch>`
- `glab mr create --fill --assignee "$ME" --remove-source-branch --description "Implements #<N>. Related to #<N>.\n\n<summary + verification results>"`
  (omit closing keywords so the issue stays open for review).
- Capture the MR URL.

### 8. Report on the issue (RESULT comment)
- `glab issue note <N>` with: what changed (files/areas), verification results, the
  MR link, and any follow-ups / discovered work.
- Clear the working state: `glab issue update <N> --unlabel in-progress`. Leave the
  issue **open and assigned** for the user to review, merge, and close.
- If the work is partial or blocked: leave `in-progress` off, add `blocked`, comment
  the specific blocker, and open the MR as a draft (`glab mr create --draft ...`).

### 9. Follow-ups
- File new issues for discovered work and cross-reference them (mention `#<N>` so
  GitLab back-links). Tag `deferred` / `artifacts-blocked` as appropriate.

Stop after one issue and summarize in chat with the MR and issue links.
