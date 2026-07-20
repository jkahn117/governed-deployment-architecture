/**
 * Runtime identity for the platform-owned AI gatekeeper Worker.
 *
 * Tenant app deploys bind this script as `env.AI` when the app has an enabled AI
 * capability grant. Keeping the script name centralized avoids drift between the
 * provisioner, WFP deployer, and deployment runbook.
 */
export const AI_GATEKEEPER_SCRIPT_NAME = "gda-ai-gatekeeper";

/** Named RPC entrypoint exposed by the gatekeeper Worker. */
export const AI_GATEKEEPER_ENTRYPOINT = "AiGatekeeperEntrypoint";
