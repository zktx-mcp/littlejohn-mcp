import { z } from "zod";
import {canonicalJsonStringify, captureCanonicalJson, deepFreezeValue, jsonObject} from "../core/client.js";
import {chainAnchorSchema} from "../evm/primitives.js";
import {evmAddressSchema, evmChainIdSchema} from "../evm/identities.js";
import {erc20AssetIdentitySchema, nativeAssetIdentitySchema, maximumTokenDecimals} from "../evm/amounts.js";
import { ethereumMainnetId, ethereumMarketAssets, ethereumUsdc, ethereumUsdcDecimals, nativeAssetUnitFor, productChainId, productUsdgAsset } from "../registry/client.js";

import {
  officialAssetSourceDefinition, officialAssetSourceLabelSchema,
  officialAssetSourceMemberSchema, officialAssetSnapshotEvidenceSchema,
  stockFactoryVerificationResultSchema,
} from "../registry/official-asset-contract.js";
import { poolPriceReadReasons, poolPriceStateSchema, poolPriceFailureStatus, type PoolPriceState } from "../protocols/pool-price-contract.js";
import { uniswapV2FactoryAddress } from "../protocols/uniswap-v2/deployment.js";
import { uniswapV3FactoryAddress } from "../protocols/uniswap-v3/deployment.js";
import { ethereumEthUsdcPool, ethereumV4Source, uniswapV4ContractAddresses } from "../protocols/uniswap-v4/deployment.js";
import { poolCandidateSchema, poolCandidateSourceResultSchema } from "./source-contract.js";
import { marketPriceRatioSchema, tokenUnitPoolPrice } from "./numeric.js";

const chainInput = {chainId: evmChainIdSchema.optional()};
export const poolPricesInputSchema = z.union([
  jsonObject({ ...chainInput, symbol: officialAssetSourceLabelSchema.transform((s) => s.toUpperCase()).pipe(officialAssetSourceLabelSchema) }).strict(),
  jsonObject({ ...chainInput, tokenAddress: evmAddressSchema }).strict(),
  jsonObject({ ...chainInput, native: z.literal(true) }).strict(),
]);
export type PoolPricesInput = z.infer<typeof poolPricesInputSchema>;
export const marketAssetsInputSchema = jsonObject(chainInput).strict();
const robinhoodCatalogSchema = jsonObject({
  chainId: z.literal(productChainId),
  snapshot: officialAssetSnapshotEvidenceSchema,
  members: z.array(officialAssetSourceMemberSchema).max(officialAssetSourceDefinition.memberLimit),
}).strict();
export const ethereumCatalog = deepFreezeValue({
  chainId: ethereumMainnetId, coverage: "product_selected" as const,
  assets: ethereumMarketAssets, deploymentSource: ethereumV4Source.uri,
});
const catalogAsset = jsonObject({role: z.enum(["base", "quote"]), symbol: z.string(),
  asset: z.union([nativeAssetIdentitySchema, erc20AssetIdentitySchema])}).strict();
const ethereumCatalogSchema = jsonObject({
  chainId: z.literal(ethereumMainnetId), coverage: z.literal("product_selected"),
  assets: z.array(catalogAsset), deploymentSource: z.literal(ethereumV4Source.uri),
}).strict().refine(data => same(data, ethereumCatalog), "Market assets differ from the registered market.");
export const marketAssetsDataSchema = z.union([robinhoodCatalogSchema, ethereumCatalogSchema]);
export type MarketAssetsData = z.infer<typeof marketAssetsDataSchema>;

const decimalsSchema = z.number().int().nonnegative().max(maximumTokenDecimals);
const selected = {
  chainId: z.literal(productChainId),
  snapshot: officialAssetSnapshotEvidenceSchema,
  member: officialAssetSourceMemberSchema,
};
const marketCandidateSchema = z.union([poolCandidateSchema, jsonObject({
  coverage: z.literal("product_selected"), poolId: z.literal(ethereumEthUsdcPool.poolId),
  protocol: z.literal("uniswap_v4"), status: z.literal("candidate"),
}).strict()]);
export const pricedPoolSchema = z.discriminatedUnion("status", [
  jsonObject({ status: z.literal("verified"), candidate: marketCandidateSchema,
    state: poolPriceStateSchema, price: marketPriceRatioSchema }).strict(),
  jsonObject({ status: z.literal("unsupported"), candidate: marketCandidateSchema }).strict(),
  jsonObject({ status: z.literal("invalid"), candidate: marketCandidateSchema,
    reason: z.enum(poolPriceReadReasons) }).strict(),
  jsonObject({ status: z.literal("unavailable"), candidate: marketCandidateSchema,
    reason: z.enum(poolPriceReadReasons) }).strict(),
]);
export type PricedPool = z.infer<typeof pricedPoolSchema>;
const robinhoodPricesSchema = z.discriminatedUnion("status", [
  jsonObject({
    chainId: z.literal(productChainId), status: z.literal("selection_unavailable"), snapshot: officialAssetSnapshotEvidenceSchema,
    reason: z.enum(["official_asset_not_found", "official_asset_ambiguous", "official_asset_not_active"]),
    candidates: z.array(officialAssetSourceMemberSchema).max(officialAssetSourceDefinition.memberLimit),
  }).strict(),
  jsonObject({
    ...selected, status: z.literal("asset_unavailable"), block: chainAnchorSchema,
    source: poolCandidateSourceResultSchema,
    verification: stockFactoryVerificationResultSchema,
    reason: z.enum(["stock_factory_unavailable", "token_decimals_unavailable"]),
  }).strict(),
  jsonObject({
    ...selected, baseAsset: erc20AssetIdentitySchema, quoteAsset: erc20AssetIdentitySchema, status: z.literal("available"), block: chainAnchorSchema,
    verification: stockFactoryVerificationResultSchema,
    baseDecimals: decimalsSchema, quoteDecimals: decimalsSchema,
    source: poolCandidateSourceResultSchema,
    pools: z.array(pricedPoolSchema),
  }).strict(),
]);
export const isNativeMarketRequest = (request: PoolPricesInput) =>
  "native" in request || ("symbol" in request && request.symbol === "ETH");

export const ethereumPriceCandidate = deepFreezeValue({
  poolId: ethereumEthUsdcPool.poolId, protocol: ethereumEthUsdcPool.protocol, status: "candidate" as const,
  coverage: "product_selected" as const,
});
const ethereumSelection = {
  chainId: z.literal(ethereumMainnetId), baseAsset: nativeAssetIdentitySchema, quoteAsset: erc20AssetIdentitySchema,
  coverage: z.literal("product_selected"), block: chainAnchorSchema,
};
const ethereumPriceSchema = z.union([
  jsonObject({...ethereumSelection, status: z.literal("available"), baseDecimals: decimalsSchema,
    quoteDecimals: decimalsSchema, pools: z.array(pricedPoolSchema).length(1)}).strict(),
  jsonObject({...ethereumSelection, status: z.literal("asset_unavailable"),
    reason: z.literal("token_decimals_unavailable")}).strict(),
  jsonObject({
    ...ethereumSelection, status: z.literal("asset_unavailable"), reason: z.literal("token_decimals_inconsistent"),
    expectedQuoteDecimals: z.literal(ethereumUsdcDecimals),
    observedQuoteDecimals: decimalsSchema,
  }).strict().refine(data => data.observedQuoteDecimals !== data.expectedQuoteDecimals,
    "A decimals conflict requires different registered and observed units."),
]);
const noMarketSchema = jsonObject({chainId: evmChainIdSchema, status: z.literal("market_unavailable"),
  reason: z.literal("no_registered_market")}).strict();
export const poolPricesDataSchema = z.union([robinhoodPricesSchema, ethereumPriceSchema, noMarketSchema]);
export type RobinhoodPriceData = z.infer<typeof robinhoodPricesSchema>;
export type EthereumPriceData = z.infer<typeof ethereumPriceSchema>;
export type PoolPricesData = z.infer<typeof poolPricesDataSchema>;

const same = (a: unknown, b: unknown) => canonicalJsonStringify(captureCanonicalJson(a)) === canonicalJsonStringify(captureCanonicalJson(b));
export const priceFromPoolState = (state: PoolPriceState, base: import("../evm/amounts.js").AssetIdentity, baseDecimals: number, quoteDecimals: number) => {
  const forward = base.kind === "native" || state.token0 === base.address;
  const numerator = state.protocol === "uniswap_v2"
    ? BigInt(forward ? state.reserve1 : state.reserve0)
    : forward ? BigInt(state.sqrtPriceX96) ** 2n : 1n << 192n;
  const denominator = state.protocol === "uniswap_v2"
    ? BigInt(forward ? state.reserve0 : state.reserve1)
    : forward ? 1n << 192n : BigInt(state.sqrtPriceX96) ** 2n;
  return tokenUnitPoolPrice({ numerator, denominator, baseDecimals, quoteDecimals });
};

export const assertPoolPricesData = (data: PoolPricesData): void => {
  if (data.status === "market_unavailable") return;
  if (!("snapshot" in data)) {
    if (data.block.chainId !== ethereumMainnetId || !same(data.baseAsset, ethereumMarketAssets[0]!.asset) ||
        !same(data.quoteAsset, ethereumUsdc)) throw new TypeError("Ethereum price currency or block mismatch.");
    if (data.status === "asset_unavailable") return;
    const row = data.pools[0]!;
    if (data.baseDecimals !== Number(nativeAssetUnitFor(ethereumMainnetId)!.decimals) || data.quoteDecimals !== ethereumUsdcDecimals ||
        !same(row.candidate, ethereumPriceCandidate) || row.status === "unsupported") throw new TypeError("Invalid ETH/USDC price inputs.");
    if (row.status === "verified") {
      if (row.state.chainId !== data.chainId || row.state.protocol !== "uniswap_v4" || row.state.deploymentAddress !== ethereumEthUsdcPool.poolManager ||
          row.state.poolId !== ethereumEthUsdcPool.poolId || !same(row.state.poolKey, ethereumEthUsdcPool.poolKey) ||
          !same(row.price, priceFromPoolState(row.state, data.baseAsset, data.baseDecimals, data.quoteDecimals))) {
        throw new TypeError("Price differs from the selected Ethereum pool.");
      }
    } else if (poolPriceFailureStatus(row.reason) !== row.status) throw new TypeError("Invalid pool failure.");
    return;
  }
  if (data.status === "selection_unavailable") {
    if ((data.reason === "official_asset_not_found" && data.candidates.length !== 0) ||
        (data.reason === "official_asset_ambiguous" && data.candidates.length < 2) ||
        (data.reason === "official_asset_not_active" && (data.candidates.length !== 1 || data.candidates[0]?.status === "active"))) {
      throw new TypeError("Official selection outcome contradicts its candidates.");
    }
    return;
  }
  if (data.member.status !== "active" || data.block.chainId !== productChainId || !same(data.member, data.verification.member) ||
      data.source.stockTokenAddress !== data.member.contractAddress ||
      (data.verification.status === "verified" && !same(data.block, data.verification.verification.block))) {
    throw new TypeError("The selected asset verification has a different identity or block.");
  }
  if (data.status === "asset_unavailable") {
    if ((data.reason === "stock_factory_unavailable") !== (data.verification.status === "unavailable")) {
      throw new TypeError("Asset availability contradicts its verification.");
    }
    return;
  }
  if (!same(data.quoteAsset, productUsdgAsset) || data.baseAsset.chainId !== productChainId || data.baseAsset.address !== data.member.contractAddress || data.verification.status !== "verified" || data.source.stockTokenAddress !== data.member.contractAddress ||
      data.source.candidates.length !== data.pools.length) throw new TypeError("Price result changed its admitted candidates or asset.");
  for (let index = 0; index < data.pools.length; index += 1) {
    const row = data.pools[index]!;
    if (!same(row.candidate, data.source.candidates[index])) throw new TypeError("Price row changed candidate identity or order.");
    if (row.status === "unsupported") {
      if (row.candidate.status !== "unsupported") throw new TypeError("Unsupported price row has a supported candidate.");
      continue;
    }
    if (row.candidate.status === "unsupported") throw new TypeError("An unsupported candidate cannot be read as a registered protocol.");
    if (row.status !== "verified") {
      if (poolPriceFailureStatus(row.reason) !== row.status ||
          (row.candidate.status === "invalid" && row.status !== "invalid")) throw new TypeError("Pool failure classification differs from its owning meaning.");
      continue;
    }
    const state = row.state;
    const stock = data.member.contractAddress;
    if (row.candidate.status !== "candidate" || state.chainId !== data.chainId || state.protocol !== row.candidate.protocol || state.poolId !== row.candidate.poolId ||
        state.token0 !== (stock < productUsdgAsset.address ? stock : productUsdgAsset.address) ||
        state.token1 !== (stock < productUsdgAsset.address ? productUsdgAsset.address : stock)) {
      throw new TypeError("Verified pool differs from the requested pair or candidate.");
    }
    const deployment = state.protocol === "uniswap_v2" ? uniswapV2FactoryAddress :
      state.protocol === "uniswap_v3" ? uniswapV3FactoryAddress : uniswapV4ContractAddresses.poolManager;
    if (state.deploymentAddress !== deployment || !same(row.price, priceFromPoolState(state, data.baseAsset, data.baseDecimals, data.quoteDecimals))) {
      throw new TypeError("Price arithmetic or deployment identity is inconsistent.");
    }
  }
};

export const assertPoolPricesRequest = (input: PoolPricesInput, data: PoolPricesData): void => {
  const chainId = input.chainId ?? productChainId;
  if (chainId !== data.chainId) throw new TypeError("Requested market chain mismatch.");
  if (data.status === "market_unavailable") {
    if (!(chainId === ethereumMainnetId ? !isNativeMarketRequest(input) : chainId === productChainId && isNativeMarketRequest(input))) {
      throw new TypeError("Unexpected unavailable market.");
    }
    return;
  }
  if (!("snapshot" in data)) {
    if (!isNativeMarketRequest(input)) throw new TypeError("Different Ethereum market requested.");
    return;
  }
  if (isNativeMarketRequest(input)) throw new TypeError("A Stock Token cannot stand in for native ETH.");
  const members = data.status === "selection_unavailable" ? data.candidates : [data.member];
  if (members.some((member) => "symbol" in input ? member.sourceSymbol !== input.symbol : !("tokenAddress" in input) || member.contractAddress !== input.tokenAddress)) {
    throw new TypeError("Price result changed its selected official asset.");
  }
};
