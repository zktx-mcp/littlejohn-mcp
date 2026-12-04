import { z } from "zod";
import { captureCanonicalJson, canonicalJsonStringify, type EvidenceReplayBinder, jsonObject, staticScopeExclusionSchema } from "../../core/client.js";
import {defineEvmReadCapability} from "../../evm/capability.js";
import {evmChainIdSchema, evmAddressSchema} from "../../evm/identities.js";
import { officialAssetStatusSchema, officialAssetSnapshotEvidenceSchema } from "../../registry/official-asset-contract.js";
import { officialAssetErrorRegistry } from "../../registry/error-registry.js";
import {ethereumMainnetId, productChainId} from "../../registry/client.js";
import {createMarketListingEvidence} from "../../registry/market-scope-evidence.js";
import {ethereumEthUsdcPool, ethereumV4Source} from "./deployment.js";
import { uniswapV4PoolCatalog } from "./catalog.js";
import { uniswapV4PoolIdSchema, uniswapV4PoolKeySchema } from "./identity.js";

const listing = createMarketListingEvidence({
  capabilityId: "uniswap_v4.list_pools", officialConclusionId: "pool_candidates_observed", officialFactId: "official_membership",
});
const exclusions = [
  { id: "candidate_catalog", message: "Only packaged candidates for the requested chain and base asset are covered; this is not an all-market or best-route result." },
  { id: "live_execution", message: "Current pool existence, deployed code and liquidity require on-chain reads. Trading requires a separate quote and transaction review." },
].map((value) => staticScopeExclusionSchema.parse(value));
const chain = {chainId: evmChainIdSchema.optional()};
export const uniswapV4PoolsInputSchema = z.union([
  jsonObject({...chain, tokenAddress: evmAddressSchema}).strict(),
  jsonObject({...chain, native: z.literal(true)}).strict(),
]);

const officialData = jsonObject({
  chainId: z.literal(productChainId),
  stockTokenAddress: evmAddressSchema,
  snapshot: officialAssetSnapshotEvidenceSchema,
  assetStatus: officialAssetStatusSchema.nullable(),
  candidates: z.array(jsonObject({ poolId: uniswapV4PoolIdSchema, stockTokenAddress: evmAddressSchema, poolKey: uniswapV4PoolKeySchema }).strict())
    .max(uniswapV4PoolCatalog.length),
}).strict().superRefine((value, context) => {
  const expected = value.assetStatus === "active" ? uniswapV4PoolCatalog.filter((pool) => pool.stockTokenAddress === value.stockTokenAddress) : [];
  if (canonicalJsonStringify(captureCanonicalJson(expected)) !== canonicalJsonStringify(captureCanonicalJson(value.candidates))) {
    context.addIssue({ code: "custom", message: "Pool candidates do not match the exact admitted catalog and selected asset." });
  }
});
const registeredPoolSchema = jsonObject({
  chainId: evmChainIdSchema, protocol: z.literal("uniswap_v4"), poolManager: evmAddressSchema,
  poolId: uniswapV4PoolIdSchema, poolKey: uniswapV4PoolKeySchema,
}).strict();

export const ethereumV4PoolListing = (base: "native" | z.infer<typeof evmAddressSchema>) => ({
  chainId: ethereumMainnetId,
  coverage: "product_selected" as const,
  deploymentSource: ethereumV4Source.uri,
  base,
  candidates: base === "native" ? [ethereumEthUsdcPool] : [],
});

const ethereumListingSchema = jsonObject({
  chainId: z.literal(ethereumMainnetId), coverage: z.literal("product_selected"),
  deploymentSource: z.literal(ethereumV4Source.uri),
  base: z.union([z.literal("native"), evmAddressSchema]),
  candidates: z.array(registeredPoolSchema),
}).strict().refine(data => canonicalJsonStringify(captureCanonicalJson(data.candidates)) ===
  canonicalJsonStringify(captureCanonicalJson(ethereumV4PoolListing(data.base).candidates)),
  "Pool candidates differ from the registered Ethereum market.");

const robinhoodNativeListingSchema = jsonObject({
  chainId: z.literal(productChainId), coverage: z.literal("product_selected"), base: z.literal("native"),
  candidates: z.array(registeredPoolSchema).length(0),
}).strict();
export const uniswapV4PoolsDataSchema = z.union([officialData, ethereumListingSchema, robinhoodNativeListingSchema]);
export const v4MembershipClaim = (data: Pick<z.infer<typeof officialData>, "stockTokenAddress" | "snapshot" | "assetStatus">) =>
  captureCanonicalJson({stockTokenAddress: data.stockTokenAddress, snapshot: data.snapshot, assetStatus: data.assetStatus});

export const uniswapV4PoolsEvidence = Object.freeze({
  definition: listing.definition, target: listing.target,
  observationTargets: (input: z.infer<typeof uniswapV4PoolsInputSchema>) =>
    listing.targetsFor(input.chainId !== ethereumMainnetId && "tokenAddress" in input),
  declaration: (input: z.infer<typeof uniswapV4PoolsInputSchema>, data: z.infer<typeof uniswapV4PoolsDataSchema>, binder: EvidenceReplayBinder) =>
    listing.declare(input, "snapshot" in data ? v4MembershipClaim(data) : undefined, binder),
  staticScopeExclusions: exclusions,
});
export const uniswapV4PoolsCapability = defineEvmReadCapability({
  capabilityId: "uniswap_v4.list_pools", contractVersion: "2", inputSchema: uniswapV4PoolsInputSchema,
  dataSchema: uniswapV4PoolsDataSchema, failureCodes: officialAssetErrorRegistry.values().map((value) => value.code), evidence: uniswapV4PoolsEvidence,
  validateIntrinsicData(data, context) {
    uniswapV4PoolsDataSchema.parse(data);
    for (const exclusion of exclusions) context.assertDeclaredScopeExclusion(exclusion);
  },
  validateSuccess(data, context) { if (context.chainId !== data.chainId) throw new TypeError("Pool listing scope mismatch."); },
  validateRequest(input, data) {
    const base = "native" in input ? "native" : input.tokenAddress;
    if ((input.chainId ?? productChainId) !== data.chainId || base !== ("snapshot" in data ? data.stockTokenAddress : data.base)) throw new TypeError("Pool listing changed its selected asset.");
  },
});
