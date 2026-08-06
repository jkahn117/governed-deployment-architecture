import type { ControlPlaneRepository } from "./repository.js";

// compose.ts reads the binding and passes the namespace here.
export type ControlPlaneStoreNamespaceBinding = {
  getByName(name: string): ControlPlaneRepository;
};

// All control-plane state lives in a single Durable Object instance so reads
// and writes from any isolate converge on the same store.
const CONTROL_PLANE_STORE_INSTANCE = "control-plane";

/**
 * Returns the control-plane repository from the shared-store Durable Object.
 *
 * The namespace is resolved by compose.ts from the Worker env and passed here.
 * When absent (tests), compose injects an in-memory repository directly instead.
 */
export function resolveControlPlaneRepository(
  namespace: ControlPlaneStoreNamespaceBinding,
): ControlPlaneRepository {
  return namespace.getByName(CONTROL_PLANE_STORE_INSTANCE);
}
