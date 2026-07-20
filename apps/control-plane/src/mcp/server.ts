import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { operationCatalog } from "@gda/operations";
import { z } from "zod";
import { extractForwardableAuthHeaders } from "../identity.js";
import type { ControlPlaneHono } from "../http/auth.js";

/**
 * Co-located MCP adapter for the control plane.
 *
 * Identity is NOT supplied by the LLM. When this endpoint is fronted by
 * Cloudflare Access, the human user authenticates via OAuth and every request
 * carries the Access token; we simply forward that token (and the dev-mode
 * identity headers locally) onto the internal HTTP calls, so the HTTP API's auth
 * middleware resolves the same trusted caller. The MCP layer therefore never
 * sees or asserts a tenant/actor — it is a pure, identity-preserving proxy.
 */

type ControlPlaneMcpRuntime = {
  env: unknown;
};

// Handles the co-located MCP endpoint while keeping the HTTP API as policy source of truth.
export async function handleControlPlaneMcpRequest(input: {
  controlPlane: ControlPlaneHono;
  request: Request;
  env: unknown;
  executionCtx?: ExecutionContext;
}): Promise<Response> {
  const { createMcpHandler } = await import("agents/mcp");
  // Capture the caller's trust material so internal API calls re-present it.
  const authHeaders = extractForwardableAuthHeaders(input.request);
  const server = createControlPlaneMcpServer(input.controlPlane, authHeaders, {
    env: input.env,
  });
  const handler = createMcpHandler(server, { route: "/mcp" });

  return handler(
    input.request,
    input.env,
    input.executionCtx ?? createNoopExecutionContext(),
  );
}

// Builds a per-request MCP server so transport state cannot leak between clients.
function createControlPlaneMcpServer(
  controlPlane: ControlPlaneHono,
  authHeaders: Record<string, string>,
  runtime: ControlPlaneMcpRuntime,
): McpServer {
  const server = new McpServer({
    name: "gda-control-plane",
    version: "0.1.0",
  });

  // Generate the 1:1 operation tools from the shared catalog. Only operations
  // that declare an `mcp` surface and are not human-only are exposed to the LLM,
  // so human-only operations (e.g. approveBuild) are structurally absent here.
  // The adapter validates input against the spec's schema, maps it onto the full
  // operation request body (injecting platform-owned fields), and POSTs to the
  // HTTP route — HTTP stays the policy source of truth.
  for (const entry of Object.values(operationCatalog)) {
    const spec = entry.surfaces.mcp;

    if (spec === undefined || entry.human) {
      continue;
    }

    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
      },
      async (args) => {
        const body = spec.toRequestBody(args as Record<string, unknown>);
        return mcpJson(
          await postControlPlaneJson(
            controlPlane,
            runtime,
            authHeaders,
            `/operations/${entry.id}`,
            body,
          ),
        );
      },
    );
  }

  // watch_build is a composite tool (a polling loop over getBuildSessionSnapshot),
  // not a 1:1 operation, so it stays hand-written alongside the generated tools.
  server.registerTool(
    "watch_build",
    {
      title: "Watch Build",
      description:
        "Poll a build attempt until it reaches preview-ready or a terminal state (succeeded/failed). " +
        "The platform builds and validates the pushed source in a sandbox; do not build locally. " +
        "Call this after you push a commit to the app's source repository and locate the attempt with find_build_attempt_by_source. " +
        "Returns the build attempt status, preview URL (if preview is ready), and recent events. " +
        "The build pauses at preview-ready awaiting human approval before promoting to production: " +
        "share the dashboardUrl from get_deployment_instructions so a human can approve (you cannot approve). " +
        "Once approved it promotes to the productionUrl from get_deployment_instructions. " +
        "Call repeatedly if the build is still running and this call times out.",
      inputSchema: {
        buildAttemptId: z.string().describe("Build attempt id returned by find_build_attempt_by_source."),
        maxWaitSeconds: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(20)
          .describe("Maximum seconds to wait before returning current state. Defaults to 20."),
      },
    },
    async ({ buildAttemptId, maxWaitSeconds }) => {
      // Poll getBuildSessionSnapshot until we see a terminal event or time out.
      // Terminal conditions: build attempt status is not "queued"/"running", or
      // a "preview-ready" event is present in the event stream.
      const pollIntervalMs = 2500;
      const deadlineMs = Date.now() + (maxWaitSeconds ?? 20) * 1000;
      let lastResponse: unknown = null;

      while (Date.now() < deadlineMs) {
        const response = await postControlPlaneJson(
          controlPlane,
          runtime,
          authHeaders,
          "/operations/getBuildSessionSnapshot",
          { buildAttemptId },
        );
        lastResponse = response;

        // Check for terminal or preview-ready state in the response.
        if (
          typeof response === "object" &&
          response !== null &&
          "body" in response &&
          typeof (response as Record<string, unknown>)["body"] === "object"
        ) {
          const body = (response as Record<string, unknown>)["body"] as Record<string, unknown>;
          const attempt = body["buildAttempt"] as Record<string, unknown> | undefined;
          const events = body["buildEvents"] as unknown[] | undefined;

          // Stop polling when the attempt has a non-running terminal status.
          const status = attempt?.["status"] as string | undefined;
          if (status === "succeeded" || status === "failed" || status === "canceled") {
            break;
          }

          // Stop polling when a preview-ready event is present — the build is
          // waiting for human approval and the LLM's job is done.
          const hasPreviewReady = Array.isArray(events) &&
            events.some(
              (e) =>
                typeof e === "object" &&
                e !== null &&
                (e as Record<string, unknown>)["stage"] === "preview-ready",
            );
          if (hasPreviewReady) {
            break;
          }
        }

        // Not terminal yet; wait before next poll.
        await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
      }

      return mcpJson(lastResponse);
    },
  );

  return server;
}

async function postControlPlaneJson(
  controlPlane: ControlPlaneHono,
  runtime: ControlPlaneMcpRuntime,
  authHeaders: Record<string, string>,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const response = await controlPlane.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Re-present the caller's identity so the API auth middleware can verify it.
      ...authHeaders,
    },
    body: JSON.stringify(body),
  }, runtime.env);

  return {
    ok: response.ok,
    status: response.status,
    body: await response.json(),
  };
}

function mcpJson(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(sanitizeMcpOutput(value), null, 2),
      },
    ],
  };
}

// MCP clients should see one app route identity: `slug`. The generated
// `projectName` is an infrastructure handle used internally for repo/resource
// names; exposing it to agents makes it look like a second app slug. Repository
// coordinates remain available as `sourceRepository.repositoryName`.
function sanitizeMcpOutput(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMcpOutput(item));
  }

  if (typeof value !== "object" || value === null) {
    return value;
  }

  const sanitized: Record<string, unknown> = {};

  for (const [key, nestedValue] of Object.entries(value)) {
    if (key === "projectName") {
      continue;
    }

    sanitized[key] = sanitizeMcpOutput(nestedValue);
  }

  return sanitized;
}

function createNoopExecutionContext(): ExecutionContext {
  return {
    passThroughOnException() {},
    waitUntil() {},
  } as unknown as ExecutionContext;
}
