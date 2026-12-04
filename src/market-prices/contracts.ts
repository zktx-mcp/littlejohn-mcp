import {capabilityIdSchema} from "../core/client.js";
import {defineEvmReadCapability} from "../evm/capability.js";
import { officialAssetErrorRegistry } from "../registry/error-registry.js";
import { officialAssetCandidateListDigest, officialAssetMemberSetDigest } from "../registry/official-asset-contract.js";
import { createMarketPriceEvidence, createMarketAssetsEvidence } from "./capability-evidence.js";
import { poolPricesErrorDefinitions } from "./error-definitions.js";
import {
  assertPoolPricesData, assertPoolPricesRequest,
  poolPricesDataSchema, poolPricesInputSchema, marketAssetsDataSchema, marketAssetsInputSchema,
} from "./result.js";

import {productChainId} from "../registry/client.js";

export const poolPricesErrorRegistry = officialAssetErrorRegistry.extend(poolPricesErrorDefinitions);
export const marketAssetsFailureCodes = Object.freeze([
  "chain_response_unavailable", "internal_error", "invalid_input",
  "official_asset_response_too_large", "official_asset_response_unavailable",
  "rate_limited", "request_aborted", "result_too_large", "runtime_busy",
  "runtime_state_unavailable", "source_inconsistent", "source_unavailable", "state_conflict",
] as const);
export const poolPricesFailureCodes = Object.freeze([
  ...marketAssetsFailureCodes, poolPricesErrorDefinitions[0].code,
] as const);
const pricesId = capabilityIdSchema.parse("market.pool_prices");
const tokensId = capabilityIdSchema.parse("market.assets");
export const marketPriceCapabilityIds = Object.freeze([tokensId, pricesId]);
export const poolPricesEvidence = createMarketPriceEvidence(pricesId);
export const marketAssetsEvidence = createMarketAssetsEvidence(tokensId);
export const poolPricesCapability = defineEvmReadCapability({
  capabilityId: pricesId, contractVersion: "1", inputSchema: poolPricesInputSchema,
  dataSchema: poolPricesDataSchema, failureCodes: poolPricesFailureCodes,
  evidence: poolPricesEvidence,
  validateIntrinsicData(data, context) {
    for (const exclusion of poolPricesEvidence.staticScopeExclusions) context.assertDeclaredScopeExclusion(exclusion);
    assertPoolPricesData(data);
  },
  validateDataContext(data, context) {
    if ("snapshot" in data && (data.snapshot.sourceObservedAt > context.evaluatedAt ||
        (data.status !== "selection_unavailable" && data.source.observedAt > context.evaluatedAt))) throw new TypeError("Price observation is later than evaluation.");
  },
  validateSuccess(data, context) { if (data.chainId !== context.chainId) throw new TypeError("Price result chain mismatch."); },
  validateRequest: assertPoolPricesRequest,
});
export const marketAssetsCapability = defineEvmReadCapability({
  capabilityId: tokensId, contractVersion: "1", inputSchema: marketAssetsInputSchema,
  dataSchema: marketAssetsDataSchema, failureCodes: marketAssetsFailureCodes,
  evidence: marketAssetsEvidence,
  validateIntrinsicData(data, context) {
    for (const exclusion of marketAssetsEvidence.staticScopeExclusions) context.assertDeclaredScopeExclusion(exclusion);
    if (!("members" in data)) return;
    if (officialAssetMemberSetDigest(data.members) !== data.snapshot.memberSetDigest ||
        officialAssetCandidateListDigest(data.members) !== data.snapshot.candidateListDigest ||
        new Set(data.members.map((member) => member.contractAddress)).size !== data.members.length ||
        data.members.some((member, index) => index > 0 && member.assetUid <= data.members[index - 1]!.assetUid)) {
      throw new TypeError("Official token catalog differs from its admitted source snapshot.");
    }
  },
  validateRequest(input, data) { if ((input.chainId ?? productChainId) !== data.chainId) throw new TypeError("Catalog request chain mismatch."); },
  validateSuccess(data, context) { if (data.chainId !== context.chainId) throw new TypeError("Catalog result chain mismatch."); },
  validateDataContext(data, context) {
    if ("snapshot" in data && data.snapshot.sourceObservedAt > context.evaluatedAt) throw new TypeError("Catalog observation is later than evaluation.");
  },
});
