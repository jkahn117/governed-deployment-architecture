import type { PolicyDecision } from "@gda/contracts";

import type { ControlPlaneRepository } from "./platforms/repository/repository.js";

/**
 * Policy gate: the shared "persist-before-branch" step for governed operations.
 *
 * PROTECTED POLICY BOUNDARY. The control plane's core audit invariant is
 * audit-first sequencing: the policy decision MUST be persisted before any
 * caller branches on allow/deny and before any side effect runs. Previously
 * every governed operation hand-wrote `savePolicyDecision(...)` then an
 * `if (decision === "deny")` branch, so the ordering was enforced only by
 * convention.
 *
 * This helper makes that ordering structural. Callers hand it the already-built
 * decision (evaluation of facts/context stays server-side in the service, where
 * the pure `evaluate*Policy` calls live) and receive the allow/deny verdict ONLY
 * after the decision has been durably saved: the `await savePolicyDecision`
 * happens inside `withPolicyGate` before it returns, so it is impossible to
 * inspect `allowed`/`decision` without the audit write having completed first.
 */

// The verdict returned once the decision is persisted. `allowed` is the
// caller-facing branch condition; `decision` is echoed back so callers can reuse
// the same value (e.g. in a 403 body or a failure message) without re-passing it.
export type PolicyGateResult = { allowed: boolean; decision: PolicyDecision };

// Persists the policy decision, THEN returns the allow/deny verdict. The persist
// is awaited before the return so callers can never branch on the decision
// without it having been recorded first (audit-first sequencing). `allowed` is
// true for any non-deny decision, mirroring the existing `decision !== "deny"`
// checks at each call site.
export async function withPolicyGate(input: {
  repository: ControlPlaneRepository;
  decision: PolicyDecision;
}): Promise<PolicyGateResult> {
  const { repository, decision } = input;
  // Audit write first: this is the boundary the gate exists to protect.
  await repository.savePolicyDecision(decision);
  return { allowed: decision.decision !== "deny", decision };
}
