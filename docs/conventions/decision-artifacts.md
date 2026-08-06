# Decision Artifacts and Knowledge Management

How knowledge lives in this repo: what each artifact type is for, where it lives, when it's created, and when it dies. The core principle: **code is the only living spec**. Everything else is either a snapshot (ADR), disposable work-tracking (scratch), or navigation (docs). No maintained description of what the system "should" be — that rots.

## The four categories

| Artifact                    | Purpose                                                        | Where it lives | Lifecycle                                                                                               |
| --------------------------- | -------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| **ADR**                     | Record _why_ a decision was made — a snapshot                  | `docs/adr/`    | Write once. Never edit. Supersede with a new ADR that links the old. Immutable history.                 |
| **Ticket / scratch**        | Track _work to be done_ — planning, wayfinding, research notes | `.scratch/`    | Born when work starts. Dies when work completes. Delete, do not archive.                                |
| **Code + tests + comments** | Describe _what the system is_ — the living truth               | source files   | Living. This is the only maintained spec. Tests pin behavior; comments explain _why_ where non-obvious. |
| **Docs**                    | Navigation and onboarding — _how to find your way_             | `docs/`        | Maintain lightly. Delete aggressively when stale.                                                       |

## Where things go

The most common confusion: planning and wayfinding work landing in `docs/` instead of `.scratch/`. The rule is simple:

- **`.scratch/`** — planning, tickets, wayfinding maps, research notes, prototype scratch. All disposable.
- **`docs/adr/`** — decision records only. Numbered, immutable.
- **`docs/`** — README, glossary, runbooks, conventions, architecture overviews. Navigation and onboarding, not work-tracking.
- **source** — the system itself.

If it's tracking work in progress, it belongs in `.scratch/`. If it's recording a decision for the future, it belongs in `docs/adr/`. If it's helping someone find their way, it belongs in `docs/`.

## ADR-worthy criteria

A decision is ADR-worthy if it meets any one of these:

- **Constrains future work** — others must follow this pattern or work within this constraint
- **Crosses a policy boundary** — identity, quota, audit sequencing, auth, security
- **Sets a precedent** — first instance of a pattern others will copy
- **Reverses or amends an existing ADR** — supersedes it explicitly, linking the old

Everything else stays in commits, comments, and code. Most decisions are not ADR-worthy — that's fine and expected.

## The promotion pipeline

```
scratch ticket (disposable)
   │
   ├─ work happens, decision emerges
   │
   ▼
resolution check: is this ADR-worthy?
   │
   ├─ no  → dispose the ticket, done
   └─ yes → flag to the user (soft gate)
              │
              ├─ user says yes → write the ADR, then dispose the ticket
              └─ user says no  → dispose the ticket, decision lives in code/commits
```

The ADR _is_ the trace. The scratch ticket is truly disposable — delete it, don't archive it. The decision record is what persists; the work-tracking artifact is not.

## Enforcement: soft gate, three checkpoints

The agent enforces this as part of the working process, not as a separate maintenance task. The gate is **soft**: the agent flags ADR-worthy decisions and the user decides whether to promote. The agent never blocks ticket closure, but it does not silently skip the check.

1. **At wayfinder decision resolution** — when a decision ticket resolves, the agent runs the ADR-worthy check. If yes, it flags it to the user before disposing the ticket. This is the primary path for larger work.

2. **At work completion** — before declaring a task done, the agent does a decision sweep: "did anything significant get decided that isn't already captured?" If yes and it's ADR-worthy, it flags it.

3. **Proactive flagging** — during implementation, if the agent makes a decision that feels significant, it flags it at completion rather than silently moving on.

## Code comments vs ADRs

Comments and ADRs answer different questions:

- **Comment** — explains _why this code is the way it is_ right now, for the person reading this file. Lives with the code, rots with the code, gets updated when the code changes.
- **ADR** — records _why we chose this approach over alternatives_ at a point in time, for someone who arrives later and wonders if the decision still holds. Immutable snapshot.

If the _why_ is local to a function or module, it's a comment. If the _why_ constrains decisions elsewhere in the system or future work, it's an ADR. When in doubt, start with a comment; promote to an ADR when the decision's reach exceeds the file.

## Docs lifecycle

Docs in `docs/` are navigation and onboarding. They are not specs and they are not work-tracking.

- **Create** when something helps someone find their way: a glossary, a runbook, an architecture overview, a convention.
- **Update** when the navigation changes — a new area of the system, a renamed concept.
- **Delete** aggressively when stale. A doc that describes something the code no longer does is worse than no doc. If you're not sure it's current, it probably isn't.

## Disposal rules

- **Scratch tickets**: delete when the work completes. The decision record (ADR, if any) is the trace; the ticket is not.
- **ADRs**: never delete. Supersede with a new ADR that links the old and explains what changed.
- **Docs**: delete when stale. Do not leave orphaned docs describing things that no longer exist.
- **Code**: the code is the truth. Dead code is deleted, not commented out.

## Portability

This convention is written to be repo-agnostic. Copy it into any repo's `docs/conventions/` and point the repo's `AGENTS.md` at it. The directory names (`.scratch/`, `docs/adr/`, `docs/`) are conventions, not hard requirements — adapt them to the repo, keep the lifecycles.
