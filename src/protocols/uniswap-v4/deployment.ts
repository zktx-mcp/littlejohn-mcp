import {contractRuntimeCodeIdentitySchema} from "../../intelligence/analysis-contract.js";
import {deepFreezeValue} from "../../core/client.js";
import {evmAddressSchema} from "../../evm/identities.js";
import {ethereumMainnetId, ethereumUsdc, productChainId} from "../../registry/client.js";
import { protocolIdSchema } from "../contracts.js";

import {deriveUniswapV4PoolId, nativeV4Currency, uniswapV4PoolKeySchema} from "./identity.js";

export const uniswapV4ProtocolId = protocolIdSchema.parse("uniswap_v4");
export const uniswapV4RouterVersion = "2.1.1" as const;
export const uniswapV4DeploymentSource = deepFreezeValue({
  owner: "Uniswap",
  revision: "502014cae668d512d76d2fe0df838f6990f4db53",
  uri: "https://github.com/Uniswap/contracts/blob/502014cae668d512d76d2fe0df838f6990f4db53/deployments/json/4663.json",
  chainId: productChainId,
});

export const uniswapV4ContractAddresses = deepFreezeValue({
  poolManager: evmAddressSchema.parse("0x8366a39cc670b4001a1121b8f6a443a643e40951"),
  stateView: evmAddressSchema.parse("0xf3334192d15450cdd385c8b70e03f9a6bd9e673b"),
  positionManager: evmAddressSchema.parse("0x58daec3116aae6d93017baaea7749052e8a04fa7"),
  quoter: evmAddressSchema.parse("0x8dc178efb8111bb0973dd9d722ebeff267c98f94"),
  permit2: evmAddressSchema.parse("0x000000000022d473030f116ddee9f6b43ac78ba3"),
  router: evmAddressSchema.parse("0x06afba43fd06227fa663b0daecf536f6eaa6bf99"),
});

// Code observed at the official non-proxy deployment addresses. These identities
// admit the price-read path; they do not qualify a transaction or hook.
export const uniswapV4PriceReadCodeIdentities = deepFreezeValue({
  poolManager: contractRuntimeCodeIdentitySchema.parse({
    byteLength: "24009", codeHash: "0xbd3881180b547f5fe817545743cfb4343e96b1bc6640dcd70c106b0066e95626",
  }),
  stateView: contractRuntimeCodeIdentitySchema.parse({
    byteLength: "3531", codeHash: "0x7d9c591e0956fd89d98feb4ffcfe8bf1f7a62bd485edd979fa21d104b49878a6",
  }),
  positionManager: contractRuntimeCodeIdentitySchema.parse({
    byteLength: "23877", codeHash: "0xc873e135dc9aaec88489cfbad146b4cb49d6a32e0d80326377784b7ba17670b2",
  }),
});

export const ethereumV4Source = deepFreezeValue({
  owner: "Uniswap", chainId: ethereumMainnetId, revision: "f56eb0c6016361101d103ffd2754498c9893d107",
  uri: "https://github.com/Uniswap/contracts/blob/f56eb0c6016361101d103ffd2754498c9893d107/deployments/json/1.json",
});

const ethereumV4Addresses = deepFreezeValue({
  poolManager: evmAddressSchema.parse("0x000000000004444c5dc75cb358380d2e3de08a90"),
  stateView: evmAddressSchema.parse("0x7ffe42c4a5deea5b0fec41c94c136cf115597227"),
  positionManager: evmAddressSchema.parse("0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e"),
});
const ethereumV4Codes = deepFreezeValue({
  poolManager: contractRuntimeCodeIdentitySchema.parse({byteLength: "24009", codeHash: "0x785f1014552b7ce7d5fb7d0c970ca60edee94fd00425d7ca21609acac7ce1293"}),
  stateView: contractRuntimeCodeIdentitySchema.parse({byteLength: "3531", codeHash: "0xd7947778589cf4aac9a092a4451292a2056380941635ab7006d3c691d8dfd878"}),
  positionManager: contractRuntimeCodeIdentitySchema.parse({byteLength: "23877", codeHash: "0x77e36c08b19959a30dde46dec9abe6208e371ff2f56884a56fe1e1a53615528b"}),
});

export const v4PriceDeployments = deepFreezeValue([
  {chainId: productChainId, addresses: uniswapV4ContractAddresses, codes: uniswapV4PriceReadCodeIdentities},
  {chainId: ethereumMainnetId, addresses: ethereumV4Addresses, codes: ethereumV4Codes},
]);
const ethUsdcKey = uniswapV4PoolKeySchema.parse({
  currency0: nativeV4Currency, currency1: ethereumUsdc.address, fee: 500, tickSpacing: 10, hooks: nativeV4Currency,
});
export const ethereumEthUsdcPool = deepFreezeValue({
  chainId: ethereumMainnetId, protocol: "uniswap_v4" as const, poolManager: ethereumV4Addresses.poolManager,
  poolId: deriveUniswapV4PoolId(ethUsdcKey), poolKey: ethUsdcKey,
});

// Exact deployment and immutable values qualified on Ethereum Mainnet at
// block 26,521,155. The live reader must check these identities again.
export const ethereumV4Execution = deepFreezeValue({
  chainId: ethereumMainnetId,
  routerVersion: "2.0",
  router: evmAddressSchema.parse("0x66a9893cc07d91d95644aedd05d03f95e1dba8af"),
  permit2: evmAddressSchema.parse("0x000000000022d473030f116ddee9f6b43ac78ba3"),
  quoter: evmAddressSchema.parse("0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203"),
  positionManager: ethereumV4Addresses.positionManager,
  poolManager: ethereumV4Addresses.poolManager,
  stateView: ethereumV4Addresses.stateView,
  usdcImplementation: evmAddressSchema.parse("0x43506849d7c04f9138d1a2050bbf3a0c054402dd"),
  usdcImplementationSlot: "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3",
  usdcAdminSlot: "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b",
  codes: {
    router: contractRuntimeCodeIdentitySchema.parse({byteLength: "19499", codeHash: "0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f"}),
    permit2: contractRuntimeCodeIdentitySchema.parse({byteLength: "9152", codeHash: "0xc67d1657868aa5146eaf24fb879fb1fdec3d2d493b3683a61c9c2f4fb2851131"}),
    quoter: contractRuntimeCodeIdentitySchema.parse({byteLength: "5820", codeHash: "0x06de58fa119c5deaa7a667fb92d3894e25d9160e62fb82c8d86d43b47eefe441"}),
    poolManager: ethereumV4Codes.poolManager,
    stateView: ethereumV4Codes.stateView,
    usdc: contractRuntimeCodeIdentitySchema.parse({byteLength: "2186", codeHash: "0xd80d4b7c890cb9d6a4893e6b52bc34b56b25335cb13716e0d1d31383e6b41505"}),
    usdcImplementation: contractRuntimeCodeIdentitySchema.parse({byteLength: "23464", codeHash: "0xcdfb7d322961af3acae7a8f7ee8b69c205b36f576cc5b077f170c7eb8ecbe3ea"}),
  },
});
