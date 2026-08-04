/**
 * Tail Worker for gda-app-router.
 *
 * Attached to gda-app-router via `tail_consumers` in that Worker's wrangler.jsonc.
 * Receives tail events for every request dispatched through the WFP namespace,
 * including console.log output and exceptions from User Workers. Writes one WAE
 * data point per log/exception entry into `gda_app_logs` for dashboard display.
 *
 * WAE schema for gda_app_logs (positional — do not reorder):
 *   blob1: scriptName  — the WFP user-Worker script name (the dashboard reader
 *                        derives this same name from the durable app id, so the
 *                        script name is the join key between writer and reader)
 *   blob2: message     — log message text or exception message
 *   blob3: level       — log level ("log", "error", "warn", "info", "debug")
 *   blob4: outcome     — tail event outcome ("ok", "exception", "exceededCpu", etc.)
 *   double1: timestampMs — entry timestamp in milliseconds since epoch
 *   index1: scriptName — WAE index field for efficient per-app row filtering
 */

// Platform Workers (gda-app-router, gda-control-plane, gda-tail-worker,
// gda-ai-gatekeeper, …) are all prefixed `gda-` and never carry user-app logs.
// User-Worker script names are slug-derived and open-ended (see appSlugSchema in
// @gda/contracts), so we discriminate by excluding the platform prefix rather
// than positively matching a naming shape — a positive regex cannot enumerate the
// slug namespace and would drop new apps whose names fall outside it.
const PLATFORM_SCRIPT_PREFIX = "gda-";

// Returns the user-Worker script name to log under, or undefined when the event
// belongs to a platform Worker (or has no script name) and should be skipped.
// The script name is the per-app identifier we persist; the dashboard reader
// recomputes it from the app record, so no app id needs to be recovered here.
function identifyUserWorkerScript(scriptName: string | null): string | undefined {
  if (scriptName === null || scriptName.startsWith(PLATFORM_SCRIPT_PREFIX)) {
    return undefined;
  }

  return scriptName;
}

// Joins a log message array into a single string. `TraceLog.message` is typed
// as `any` because Cloudflare serializes the full console.log argument list.
function formatLogMessage(message: unknown): string {
  if (Array.isArray(message)) {
    return (message as unknown[]).map((part) => String(part)).join(" ");
  }

  return String(message);
}

export default {
  // Processes tail events from gda-app-router. Each event represents one
  // invocation of the app-router (or a dispatched User Worker). We write one
  // WAE data point per log/exception so the dashboard can filter by appId.
  async tail(events: TraceItem[], env: Env): Promise<void> {
    for (const event of events) {
      const scriptName = identifyUserWorkerScript(event.scriptName);

      // Skip events for platform Workers (e.g. app-router itself, control
      // plane). Only persist logs from identifiable User Worker scripts.
      if (scriptName === undefined) {
        continue;
      }

      // Write one data point per console log entry.
      for (const logEntry of event.logs) {
        env.APP_LOGS.writeDataPoint({
          blobs: [
            scriptName,
            formatLogMessage(logEntry.message),
            logEntry.level,
            event.outcome,
          ],
          doubles: [logEntry.timestamp],
          indexes: [scriptName],
        });
      }

      // Write one data point per exception (always at level "error").
      for (const exception of event.exceptions) {
        env.APP_LOGS.writeDataPoint({
          blobs: [
            scriptName,
            exception.message,
            "error",
            event.outcome,
          ],
          doubles: [exception.timestamp],
          indexes: [scriptName],
        });
      }
    }
  },
};
