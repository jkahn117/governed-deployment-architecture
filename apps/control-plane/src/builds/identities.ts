/**
 * Runtime addressing helpers for the Build Orchestrator.
 *
 * This encodes the control-plane hostname convention for a build session's
 * WebSocket. It stays in the Worker because it depends on app/runtime routing.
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
