import { handleControlPlaneMcpRequest } from "../../mcp/server.js";
import type { ControlPlaneHono } from "../auth.js";

// Exposes the governed operations as an MCP server co-located with the control plane.
export function registerMcpRoutes(app: ControlPlaneHono): void {
  app.all("/mcp", async (context) => {
    const honoContext = context as typeof context & { executionCtx?: ExecutionContext };

    return handleControlPlaneMcpRequest({
      controlPlane: app,
      request: context.req.raw,
      env: context.env,
      executionCtx: honoContext.executionCtx,
    });
  });
}
