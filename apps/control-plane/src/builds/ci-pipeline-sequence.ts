/** Testable sequencing core for the governed CI runner chain. */

export type GovernedCiClaim<TClaim> = { kind: "claimed"; value: TClaim } | { kind: "exit" };

/**
 * Enforces claim -> inspection -> persisted policy -> tenant commands -> review.
 * Callbacks own Workflow steps and CI runner chaining; this function owns order.
 */
export async function runGovernedCiSequence<TClaim, TInspection, TRunner, TOutput>(input: {
  claim(): Promise<GovernedCiClaim<TClaim>>;
  inspect(claim: TClaim): Promise<{ facts: TInspection; runner: TRunner }>;
  evaluatePolicy(claim: TClaim, facts: TInspection): Promise<{ allowed: boolean }>;
  deny(claim: TClaim): Promise<void>;
  install(runner: TRunner): Promise<TRunner>;
  build(runner: TRunner): Promise<TRunner>;
  inspectOutput(runner: TRunner): Promise<{ facts: TOutput; runner: TRunner }>;
  review(claim: TClaim, facts: TOutput, runner: TRunner): Promise<void>;
}): Promise<void> {
  const claim = await input.claim();
  if (claim.kind === "exit") {
    return;
  }

  const inspected = await input.inspect(claim.value);
  const policy = await input.evaluatePolicy(claim.value, inspected.facts);
  if (!policy.allowed) {
    await input.deny(claim.value);
    return;
  }

  const installed = await input.install(inspected.runner);
  const built = await input.build(installed);
  const output = await input.inspectOutput(built);
  await input.review(claim.value, output.facts, output.runner);
}
