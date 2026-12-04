import {erc20AssetIdentitySchema, nativeAssetIdentitySchema} from "../evm/amounts.js";
import {deepFreezeValue} from "../core/client.js";
import {parseEvmAddress} from "../evm/identities.js";
import {ethereumMainnetId, productChainId} from "./product-identity.js";

export const productUsdgAsset = deepFreezeValue(erc20AssetIdentitySchema.parse({
  kind: "erc20",
  chainId: productChainId,
  address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
}));

export const ethereumUsdc = deepFreezeValue(erc20AssetIdentitySchema.parse({
  kind: "erc20", chainId: ethereumMainnetId, address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
}));
export const ethereumDefaults = deepFreezeValue([
  {contractAddress: ethereumUsdc.address},
  {contractAddress: parseEvmAddress("0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2")},
]);

// Circle's Ethereum USDC denomination is checked independently against the price block.
export const ethereumUsdcDecimals = 6;
export const ethereumMarketAssets = deepFreezeValue([
  {role: "base" as const, symbol: "ETH", asset: nativeAssetIdentitySchema.parse({kind: "native", chainId: ethereumMainnetId})},
  {role: "quote" as const, symbol: "USDC", asset: ethereumUsdc},
] as const);
