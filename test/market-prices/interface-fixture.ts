// Bindings for tests whose subject is runtime composition or another route.
// Price execution tests use the real application and protocol readers.
import { bindForHarness, createCapabilityHarness } from "../core/capability-harness.js";
import { poolPricesCapability, marketAssetsCapability, poolPricesErrorRegistry, marketPriceCapabilityIds } from "../../src/market-prices/contracts.js";
import { extendMarketPriceRuntimeSupportManifest, type RuntimeSupportManifest } from "../../src/runtime/support-manifest.js";

export const priceInterfaceBindings = () => {
  const harness = createCapabilityHarness();
  const unavailable = async () => ({ status: "failure" as const, code: "internal_error" as const, issues: [] });
  return {
    prices: bindForHarness(poolPricesCapability, harness, unavailable, poolPricesErrorRegistry),
    tokens: bindForHarness(marketAssetsCapability, harness, unavailable, poolPricesErrorRegistry),
  };
};
export const priceInterfaceManifest = (parent: RuntimeSupportManifest) =>
  extendMarketPriceRuntimeSupportManifest(parent, {
    registrations: marketPriceCapabilityIds.map((capabilityId) => ({ capabilityId,
      availability: { overall: "internal", direct: "internal", http: "unavailable", mcp: "unavailable", cli: "unavailable" } })), changes: [],
  });
