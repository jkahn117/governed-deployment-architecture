import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which live adapter the composition root selects for a deploy target.
 *
 * This is its own suite because the live WFP adapter modules are mocked: the
 * defect being guarded against published worker-apps through the assets-only
 * adapter, and no "a deployer came back" assertion can detect that — both
 * adapters satisfy the same `Deployer` port. Mocking the two factories lets the
 * selection be asserted without performing an upload or building an archive.
 */

const { createWfpWorkerDeployerMock, createWfpDeployerMock } = vi.hoisted(() => ({
  createWfpWorkerDeployerMock: vi.fn(),
  createWfpDeployerMock: vi.fn(),
}));

vi.mock("../src/platforms/deploy/wfp-worker-deployer.js", () => ({
  createWfpWorkerDeployer: createWfpWorkerDeployerMock,
}));

vi.mock("../src/platforms/deploy/wfp-deployer.js", () => ({
  createWfpDeployer: createWfpDeployerMock,
}));

// The real client constructs Cloudflare REST callers; selection does not care.
vi.mock("../src/platforms/deploy/wfp-client.js", () => ({
  createCloudflareWfpClient: () => ({}),
}));

const { compose } = await import("../src/compose.js");

// Minimal env that satisfies the live WFP deploy config, so compose takes the
// live adapter branch instead of falling back to the stub deployer.
const liveWfpEnv = {
  WFP_DEPLOY_ENABLED: "true",
  CONTROL_PLANE_ACCOUNT_ID: "account-deployer-selection",
  CONTROL_PLANE_API_TOKEN: "token-deployer-selection",
  WFP_DISPATCH_NAMESPACE: "gda-production",
  APP_ROUTER_BASE_URL: "https://apps.example.com",
};

describe("deploy target selects the live adapter", () => {
  beforeEach(() => {
    createWfpWorkerDeployerMock.mockReset();
    createWfpDeployerMock.mockReset();
    createWfpWorkerDeployerMock.mockReturnValue({ deploy: async () => undefined });
    createWfpDeployerMock.mockReturnValue({ deploy: async () => undefined });
  });

  it("publishes a wfp-worker target through the module-worker adapter", async () => {
    const services = await compose(liveWfpEnv);

    await services!.deployerForTarget("wfp-worker");

    expect(createWfpWorkerDeployerMock).toHaveBeenCalledTimes(1);
    expect(createWfpDeployerMock).not.toHaveBeenCalled();
  });

  it("publishes a wfp-assets target through the assets-only adapter", async () => {
    const services = await compose(liveWfpEnv);

    await services!.deployerForTarget("wfp-assets");

    expect(createWfpDeployerMock).toHaveBeenCalledTimes(1);
    expect(createWfpWorkerDeployerMock).not.toHaveBeenCalled();
  });

  it("passes the provisioned dispatch namespace to the selected adapter", async () => {
    const services = await compose(liveWfpEnv);

    await services!.deployerForTarget("wfp-worker");

    expect(createWfpWorkerDeployerMock).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "gda-production" }),
    );
  });

  it("uses neither live adapter when WFP config is absent", async () => {
    const services = await compose({});

    const assetsDeployer = await services!.deployerForTarget("wfp-assets");
    const workerDeployer = await services!.deployerForTarget("wfp-worker");

    // Both targets fall back to the stub deployer, which is not mocked here.
    expect(createWfpDeployerMock).not.toHaveBeenCalled();
    expect(createWfpWorkerDeployerMock).not.toHaveBeenCalled();
    expect(assetsDeployer.deploy).toBeTypeOf("function");
    expect(workerDeployer.deploy).toBeTypeOf("function");
  });
});
