import { Logger } from "@workers-powertools/logger";

// Singleton logger for the control-plane Worker. HTTP middleware enriches it
// with correlation ID + CF properties per request; background surfaces (queue,
// workflow, DO) use child() for per-invocation isolation.
export const logger = new Logger({
  serviceName: "gda-control-plane",
  logLevel: "INFO",
  persistentKeys: { system: "gda" },
});
