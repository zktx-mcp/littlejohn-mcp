import {
  extendMarketPriceRuntimeSupportManifest,
  type RuntimeSupportManifest,
} from "../runtime/support-manifest.js";
import { marketPriceCapabilityIds } from "./contracts.js";

export const extendMarketPriceSupportManifest = (parent: RuntimeSupportManifest) =>
  extendMarketPriceRuntimeSupportManifest(parent, {
    registrations: marketPriceCapabilityIds.map((capabilityId) => ({ capabilityId,
      availability: { overall: "internal", direct: "internal", http: "unavailable", mcp: "unavailable", cli: "unavailable" } })),
    changes: [],
  });
