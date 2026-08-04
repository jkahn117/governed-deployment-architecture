import { errorBody } from "../api/json.js";
import { resolveCallerContext } from "../identity.js";
import type { ControlPlaneRepository } from "../platforms/repository/repository.js";

const BUILD_SESSION_AGENT_BINDING = "BUILD_SESSIONS";

/**
 * Authorizes direct Agent HTTP and WebSocket traffic against durable build ownership.
 * Unknown and cross-tenant attempts share one response to prevent enumeration.
 */
export async function authorizeBuildSessionAgentRequest(input: {
  request: Request;
  env: unknown;
  repository: ControlPlaneRepository;
  agentRoute: { className: string; name: string };
}): Promise<Response | undefined> {
  const callerResolution = await resolveCallerContext({
    request: input.request,
    env: input.env,
  });

  if (!callerResolution.ok) {
    return Response.json(errorBody(callerResolution.message), {
      status: callerResolution.status,
    });
  }

  // Use the SDK's parsed route metadata so authorization and DO selection cannot
  // disagree on encoded names, trailing slashes, or Agent HTTP subpaths.
  if (input.agentRoute.className !== BUILD_SESSION_AGENT_BINDING) {
    return buildAttemptNotFound();
  }

  const buildAttempt = await input.repository.getBuildAttempt(input.agentRoute.name);
  if (
    buildAttempt === undefined
    || buildAttempt.tenantId !== callerResolution.caller.tenantId
  ) {
    return buildAttemptNotFound();
  }

  return undefined;
}

function buildAttemptNotFound(): Response {
  return Response.json(errorBody("build attempt was not found"), { status: 404 });
}
