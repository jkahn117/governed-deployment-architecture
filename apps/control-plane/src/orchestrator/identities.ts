/**
 * Runtime addressing helpers for the Build Orchestrator.
 *
 * These encode control-plane wiring conventions — how the app names a Workflow
 * instance and where a build session's WebSocket lives. They stay in the Worker
 * (not in `@gda/build-lifecycle`) because they bake in app/runtime specifics: a
 * deterministic idempotency key and a control-plane hostname. The pure source/
 * artifact identity builders live in `@gda/build-lifecycle`.
 */

// Returns the deterministic Agents SDK route when the control-plane origin is
// browser-routable. Without that explicit origin, clients use HTTP snapshots.
export function createBuildSessionWebSocketUrl(input: {
  buildAttemptId: string;
  publicOrigin: string | undefined;
}): string | undefined {
  if (input.publicOrigin === undefined) {
    return undefined;
  }

  const url = new URL(input.publicOrigin);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = `/agents/build-sessions/${input.buildAttemptId}`;
  url.search = "";
  url.hash = "";

  return url.toString();
}

// Names Workflow instances by app and commit so retries target a stable orchestration id.
// Uses hyphen separators only: Workflow instance ids reject characters like ":".
export function createCanonicalBuildWorkflowInstanceId(input: {
  appId: string;
  commitSha: string;
}): string {
  return `canonical-build-${input.appId}-${input.commitSha}`;
}
