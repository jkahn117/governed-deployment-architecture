/**
 * Cloudflare Worker entry point for the dashboard.
 *
 * Thin delegate to vinext's App Router handler. We keep this in-repo (rather than
 * pointing wrangler `main` at `vinext/server/app-router-entry` directly) so the
 * dashboard owns its `Env` shape — notably the `CONTROL_PLANE` service binding,
 * which server components read via `import { env } from "cloudflare:workers"`.
 * No image-optimization branch: the prototype serves its only SVG asset directly.
 */
import handler from "vinext/server/app-router-entry";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const agentProxyResponse = await proxyBuildSessionAgentRequest(request, env);

    if (agentProxyResponse !== undefined) {
      return agentProxyResponse;
    }

    return handler.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

// Same-origin proxy for live build-session Agent WebSockets. The browser cannot
// attach the dashboard's forwarded Access/dev identity headers to a direct
// control-plane WebSocket, so only this Agent route is relayed over the service
// binding where the control plane still performs the authoritative auth check.
async function proxyBuildSessionAgentRequest(
  request: Request,
  env: Env,
): Promise<Response | undefined> {
  const url = new URL(request.url);

  if (!url.pathname.startsWith("/agents/build-sessions/")) {
    return undefined;
  }

  const controlPlaneUrl = new URL(request.url);
  controlPlaneUrl.protocol = "https:";
  controlPlaneUrl.hostname = "control-plane";
  controlPlaneUrl.port = "";

  return env.CONTROL_PLANE.fetch(new Request(controlPlaneUrl, request));
}
