import {parseEvmChainId, type EvmChainId} from "../evm/identities.js";
import {ethereumMainnetId, productChainId} from "../registry/client.js";
import { admitRpcTransportTarget } from "../chain/rpc-transport-target.js";
import {
  createWalletConnectConfiguration,
  type WalletConnectConfiguration,
} from "../wallet/walletconnect-configuration.js";

export const defaultRpcUrl = "https://rpc.mainnet.chain.robinhood.com";
const officialRpcFetchUrl = admitRpcTransportTarget(defaultRpcUrl).fetchUrl;
type RpcSetting = "LITTLEJOHN_MCP_RPC_URL" | "LITTLEJOHN_MCP_ETHEREUM_RPC_URL";

const invalidRpcConfigurationErrors = new WeakSet<object>();

class InvalidRpcConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRpcConfigurationError";
    invalidRpcConfigurationErrors.add(this);
    Object.freeze(this);
  }
}

export const getInvalidRpcConfigurationError = (error: unknown): Error | undefined =>
  typeof error === "object" && error !== null && invalidRpcConfigurationErrors.has(error)
    ? error as Error
    : undefined;

export interface ConfiguredRpcEndpoint {
  readonly publicOrigin: string;
  readonly sourceOwner: "Robinhood" | "user_configured";
  readonly __configuredRpcEndpoint: unique symbol;
}

interface ConfiguredRpcEndpointState {
  readonly exactUri: string;
  readonly exactUtf8: Uint8Array;
}

const configuredRpcStates = new WeakMap<object, ConfiguredRpcEndpointState>();

export interface RuntimeChainConfiguration {
  readonly chainId: EvmChainId;
}

export interface RuntimeRpcConfiguration {
  readonly chain: RuntimeChainConfiguration;
  readonly endpoint: ConfiguredRpcEndpoint;
}

export interface RuntimeConfiguration {
  readonly chain: RuntimeChainConfiguration;
  readonly rpc: RuntimeRpcConfiguration;
  readonly ethereumRpc?: RuntimeRpcConfiguration & { readonly swapTrace?: "flatCallTracer" };
  readonly wallet: WalletConnectConfiguration;
}

const runtimeChainConfigurations = new WeakSet<object>();

const createRuntimeChainConfiguration = (chainIdInput: unknown): RuntimeChainConfiguration => {
  const chain = Object.freeze({ chainId: parseEvmChainId(chainIdInput) });
  runtimeChainConfigurations.add(chain);
  return chain;
};

export const readRuntimeChainConfiguration = (
  chain: RuntimeChainConfiguration,
): RuntimeChainConfiguration => {
  if (
    typeof chain !== "object" ||
    chain === null ||
    !runtimeChainConfigurations.has(chain)
  ) throw new TypeError("Runtime chain configuration provenance is invalid.");
  return chain;
};

const parseConfiguredRpc = (value: unknown, chainId: EvmChainId, setting: RpcSetting): ConfiguredRpcEndpoint => {
  let target: ReturnType<typeof admitRpcTransportTarget>;
  try {
    target = admitRpcTransportTarget(value);
  } catch {
    throw new InvalidRpcConfigurationError(`${setting} must be a valid absolute HTTPS URL without a fragment.`);
  }
  const sourceOwner =
    chainId === productChainId && target.fetchUrl === officialRpcFetchUrl && target.authorization === undefined
      ? "Robinhood"
      : "user_configured";
  const endpoint = Object.freeze({
    publicOrigin: target.publicOrigin,
    sourceOwner,
  }) as ConfiguredRpcEndpoint;
  configuredRpcStates.set(endpoint, Object.freeze({
    exactUri: target.exactUri,
    exactUtf8: new Uint8Array(target.exactUtf8),
  }));
  return endpoint;
};

export const readConfiguredRpcEndpoint = (
  endpoint: ConfiguredRpcEndpoint,
): Readonly<{ exactUri: string; exactUtf8: Uint8Array }> => {
  const state = typeof endpoint === "object" && endpoint !== null
    ? configuredRpcStates.get(endpoint)
    : undefined;
  if (state === undefined) throw new TypeError("Configured RPC endpoint provenance is invalid.");
  return Object.freeze({ exactUri: state.exactUri, exactUtf8: new Uint8Array(state.exactUtf8) });
};

export const readRuntimeConfiguration = (
  environment: Readonly<Record<string, string | undefined>>,
): RuntimeConfiguration => {
  const chain = createRuntimeChainConfiguration(productChainId);
  const configuredRpc = environment["LITTLEJOHN_MCP_RPC_URL"];
  const endpoint = parseConfiguredRpc(configuredRpc === undefined ? defaultRpcUrl : configuredRpc, chain.chainId, "LITTLEJOHN_MCP_RPC_URL");
  const rpc = Object.freeze({ chain, endpoint });
  const ethereumUrl = environment["LITTLEJOHN_MCP_ETHEREUM_RPC_URL"];
  const swapTrace = environment["LITTLEJOHN_MCP_ETHEREUM_SWAP_TRACE"];
  if (swapTrace !== undefined && (swapTrace !== "flatCallTracer" || ethereumUrl === undefined)) {
    throw new InvalidRpcConfigurationError(
      "LITTLEJOHN_MCP_ETHEREUM_SWAP_TRACE requires flatCallTracer and a configured LITTLEJOHN_MCP_ETHEREUM_RPC_URL.",
    );
  }
  const ethereumRpc = ethereumUrl === undefined ? undefined : Object.freeze({
    chain: createRuntimeChainConfiguration(ethereumMainnetId),
    endpoint: parseConfiguredRpc(ethereumUrl, ethereumMainnetId, "LITTLEJOHN_MCP_ETHEREUM_RPC_URL"),
    ...(swapTrace === undefined ? {} : {swapTrace}),
  });
  const wallet = createWalletConnectConfiguration(
    environment["LITTLEJOHN_MCP_WALLETCONNECT_PROJECT_ID"],
    chain, ethereumRpc === undefined ? [] : [ethereumRpc.chain.chainId],
  );
  return Object.freeze({ chain, rpc, ...(ethereumRpc && { ethereumRpc }), wallet });
};
