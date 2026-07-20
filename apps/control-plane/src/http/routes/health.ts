import type { ControlPlaneHono } from "../auth.js";

// Registers the health endpoint confirming the local service shell is reachable.
export function registerHealthRoutes(app: ControlPlaneHono): void {
  app.get("/health", (context) => {
    return context.json({ ok: true });
  });
}
