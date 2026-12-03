import {deriveEip155Reference, parseEvmChainId} from "../evm/identities.js";

/** Runtime projection of the product identity owned by docs/PRODUCT_POLICY.md. */
export const productDisplayName = "Little John MCP" as const;
export const productIdentifier = "littlejohn-mcp" as const;
// Default for unscoped requests and the network owning Robinhood-specific deployments.
export const productChainId = parseEvmChainId("eip155:4663");

export const ethereumMainnetId = parseEvmChainId("eip155:1");
export const productChainIds = Object.freeze([productChainId, ethereumMainnetId]);

const numericChainId = Number(deriveEip155Reference(productChainId));
if (!Number.isSafeInteger(numericChainId) || numericChainId <= 0) {
  throw new TypeError("The product chain ID has no safe positive numeric representation.");
}
export const productChainNumericId = numericChainId;
