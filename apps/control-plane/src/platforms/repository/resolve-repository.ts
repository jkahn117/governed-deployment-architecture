import {
  type ControlPlaneRepository,
  createInMemoryControlPlaneRepository,
} from "./repository.js";

// The shared-store Durable Object namespace stub mirrors the repository port.
// compose.ts reads the binding and passes the namespace here; resolve-repository
// no longer imports bindings.ts.
export type ControlPlaneStoreNamespaceBinding = {
  getByName(name: string): ControlPlaneRepository;
};

/**
 * Resolves the control-plane repository for a request or Workflow invocation.
 *
 * Step 3 makes the build asynchronous: the push handler and the canonical-build
 * Workflow run in separate isolates, so they must share one store. When the
 * shared-store Durable Object namespace is present we return a stub addressed by
 * the fixed instance name, which is structurally a {@link ControlPlaneRepository}
 * (its RPC methods match the port). The namespace is resolved by compose.ts
 * from the Worker env and passed here, so this module has no env dependency.
 */

// All control-plane state lives in a single Durable Object instance so reads and
// writes from any isolate converge on the same store.
const CONTROL_PLANE_STORE_INSTANCE = "control-plane";

// SHIM(store-fallback): used only when the store binding is absent (defensive;
// the binding exists under `wrangler dev`/deploy). Process-local and per-isolate,
// so it does NOT solve cross-isolate sharing — it just keeps a misconfigured
// worker from throwing. Tests/smoke inject their own resolver instead.
let fallbackRepository: ControlPlaneRepository | undefined;

export function resolveControlPlaneRepository(
  namespace?: ControlPlaneStoreNamespaceBinding,
): ControlPlaneRepository {
  if (namespace !== undefined) {
    return namespace.getByName(CONTROL_PLANE_STORE_INSTANCE);
  }

  if (fallbackRepository === undefined) {
    fallbackRepository = createInMemoryControlPlaneRepository();
  }

  return fallbackRepository;
}
