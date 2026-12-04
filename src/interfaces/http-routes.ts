import { uniswapV4PoolsCapability } from "../protocols/uniswap-v4/pools.js";
import { officialAssetInterfaceErrorMappings } from "../registry/errors.js";
import { poolPricesInterfaceErrorMappings } from "../market-prices/errors.js";
import type { CapabilityBinding } from "../core/index.js";
import { uniswapV2InterfaceErrorMappings } from "../protocols/uniswap-v2/errors.js";
import {
  CapabilityBindingRegistry,
  safeParseCapabilityInput, createApplicationFailure,
  captureCanonicalJson,
  type AnyReadCapabilityDefinition,
  type ApplicationFailure,
  type CanonicalJson,
} from "../core/index.js";
import {ethereumMainnetId, productChainId} from "../registry/client.js";
import {chainErrorRegistry} from "../chain/errors.js";
import { chainInterfaceErrorMappings } from "../chain/error-mappings.js";
import {
  tokenCatalogInterfaceErrorMappings,
} from "../token-catalog/errors.js";
import { walletInterfaceErrorMappings } from "../wallet/errors.js";
import { uniswapV2QuoteCapability } from "../protocols/uniswap-v2/client.js";
import type {
  ChainReadCapabilityPort,
  WalletConnectionReadCapabilityPort,
} from "../runtime/application-context.js";
import type {
  TokenCatalogInspectionPort,
} from "../token-catalog/ports.js";
import {
  stockTokenTradeHistoryInterfaceErrorMappings,
} from "../stock-token-trade-history/errors.js";
import {
  type StockTokenTradeHistoryReadCapabilityPort,
} from "../stock-token-trade-history/ports.js";
import type { RuntimeSupportManifest } from "../runtime/support-manifest.js";
import type { MarketPriceReadPort } from "../market-prices/ports.js";
import type {
  RouteContext,
  RouteResult,
  RuntimeRouteRegistry,
} from "../runtime/http-routing.js";
import {
  accountBalanceInterface,
  addressInspectInterface,
  capabilityCatalogInterface,
  chainStatusInterface,
  interfaceReadCapabilityRegistry,
  stockTokenTradeHistoryInterface,
  poolPricesInterface, marketAssetsInterface,
  tokenInspectInterface,
  transactionInspectInterface,
  type ReadInterfaceIdentity,
  uniswapV2QuoteInterface,
  uniswapV4PoolsInterface,
  walletConnectionInterface,
} from "./identities.js";
import { composeInterfaceCapabilityCatalog } from "./support.js";
import { publicReadResponseLimitBytes } from "../runtime/http-limits.js";

export const publicInterfaceRoutes = Object.freeze({
  accountBalanceQueries: accountBalanceInterface.http.path,
  addressInspections: addressInspectInterface.http.path,
  capabilities: capabilityCatalogInterface.http.path,
  chainStatus: chainStatusInterface.http.path,
  tokenInspections: tokenInspectInterface.http.path,
  transactionInspections: transactionInspectInterface.http.path,
  uniswapV2ExactInputQuotes: uniswapV2QuoteInterface.http.path,
  walletConnection: walletConnectionInterface.http.path,
});

const success = (body: unknown): RouteResult => ({ ok: true, body: captureCanonicalJson(body) });
const failure = (applicationFailure: ApplicationFailure): RouteResult => ({
  ok: false,
  failure: applicationFailure,
});

const invoke = async (
  bindings: Pick<CapabilityBindingRegistry, "invoke">,
  definition: AnyReadCapabilityDefinition,
  context: RouteContext,
): Promise<RouteResult> => {
  const result = await bindings.invoke(definition, context.body, { signal: context.signal });
  return result.ok ? success(result) : failure(result);
};

const readRoutes = (
  bindings: Pick<CapabilityBindingRegistry, "invoke">,
  identities: readonly ReadInterfaceIdentity[],
) => identities.map((identity) => ({
  method: identity.http.method,
  mutation: "none" as const,
  pathPattern: identity.http.path,
  successStatus: 200 as const,
  handler: (context: RouteContext) => invoke(bindings, identity.definition, context),
}));

export const createPublicReadBindings = (input: {
  readonly chainReads: ChainReadCapabilityPort;
  readonly walletConnection: WalletConnectionReadCapabilityPort;
  readonly tokenInspection: TokenCatalogInspectionPort;
  readonly uniswapV2Quote: CapabilityBinding<typeof uniswapV2QuoteCapability>;
  readonly ethereumPools?: CapabilityBinding<typeof uniswapV4PoolsCapability>;
  readonly uniswapV4Pools: CapabilityBinding<typeof uniswapV4PoolsCapability>;
  readonly tradeHistory: StockTokenTradeHistoryReadCapabilityPort;
  readonly prices: MarketPriceReadPort;
}): Pick<CapabilityBindingRegistry, "invoke"> => {
  const primary = new CapabilityBindingRegistry(interfaceReadCapabilityRegistry, [
    input.chainReads.accountBalance,
    input.chainReads.addressInspect,
    input.chainReads.chainStatus,
    input.tokenInspection,
    input.chainReads.transactionInspect,
    input.tradeHistory.binding,
    input.prices.prices,
    input.prices.tokens,
    input.uniswapV2Quote,
    input.uniswapV4Pools,
    input.walletConnection.connection,
  ]);
  const networks = new Map<string, CapabilityBindingRegistry>();
  const networkIds = new Set(input.chainReads.additionalReads?.keys());
  if (input.prices.ethereum || input.ethereumPools || input.tradeHistory.ethereum) networkIds.add(ethereumMainnetId);
  for (const chainId of networkIds) {
    const reads = input.chainReads.additionalReads?.get(chainId);
    const market = chainId === ethereumMainnetId ? input.prices.ethereum : undefined;
    networks.set(chainId, new CapabilityBindingRegistry(interfaceReadCapabilityRegistry, [
      ...(reads ? [reads.accountBalance, reads.addressInspect, reads.chainStatus, reads.transactionInspect, reads.tokenInspection] : []),
      ...(chainId === ethereumMainnetId && input.tradeHistory.ethereum ? [input.tradeHistory.ethereum] : []),
      ...(market ? [market.prices, market.tokens] : []),
      ...(chainId === ethereumMainnetId && input.ethereumPools ? [input.ethereumPools] : []),
    ]));
  }
  const networkReads = new Set<AnyReadCapabilityDefinition>([
    stockTokenTradeHistoryInterface.definition, marketAssetsInterface.definition, poolPricesInterface.definition, uniswapV4PoolsCapability,
    accountBalanceInterface.definition, addressInspectInterface.definition,
    chainStatusInterface.definition, transactionInspectInterface.definition, tokenInspectInterface.definition,
  ]);
  return {
    invoke(definition, value, call) {
      if (networkReads.has(definition)) {
        let parsed;
        try { parsed = safeParseCapabilityInput(definition, captureCanonicalJson(value)); }
        catch { return Promise.resolve(createApplicationFailure(chainErrorRegistry, "invalid_input")); }
        if (parsed.success && typeof parsed.data === "object" && parsed.data !== null) {
          const scoped = "asset" in parsed.data ? parsed.data.asset : parsed.data;
          const chainId = scoped && typeof scoped === "object" && "chainId" in scoped ? scoped.chainId : undefined;
          if (typeof chainId === "string" && chainId !== productChainId) {
            const registry = networks.get(chainId);
            const isMarket = definition === stockTokenTradeHistoryInterface.definition || definition === marketAssetsInterface.definition || definition === poolPricesInterface.definition || definition === uniswapV4PoolsCapability;
            if (!registry || (!isMarket && !input.chainReads.additionalReads?.has(chainId))) return Promise.resolve(createApplicationFailure(chainErrorRegistry, "chain_response_unavailable"));
            return registry.invoke(definition, parsed.data, call);
          }
        }
      }
      return primary.invoke(definition, value, call);
    },
  };
};

export const extendPublicInterfaceRoutes = (input: {
  readonly routes: RuntimeRouteRegistry;
  readonly bindings: Pick<CapabilityBindingRegistry, "invoke">;
  readonly supportManifest: RuntimeSupportManifest;
}): RuntimeRouteRegistry => {
  const bindings = input.bindings;
  const catalog = composeInterfaceCapabilityCatalog(input.supportManifest);

  const walletRoutes = input.routes.extend(
    readRoutes(bindings, [walletConnectionInterface]),
    walletInterfaceErrorMappings,
  );
  const chainRoutes = walletRoutes.extend([...readRoutes(bindings, [
    accountBalanceInterface,
    addressInspectInterface,
    chainStatusInterface,
    transactionInspectInterface,
  ]), {
    method: chainStatusInterface.http.method,
    mutation: "none", pathPattern: chainStatusInterface.http.path + "/{chainId}", successStatus: 200,
    handler: (context: RouteContext) => invoke(bindings, chainStatusInterface.definition,
      { ...context, body: { chainId: context.params["chainId"] } }),
  }], chainInterfaceErrorMappings);
  const tokenRoutes = chainRoutes.extend([
    ...readRoutes(bindings, [tokenInspectInterface]),
    {
      method: capabilityCatalogInterface.http.method,
      mutation: "none",
      pathPattern: capabilityCatalogInterface.http.path,
      successStatus: 200,
      handler: async () => success(catalog as unknown as CanonicalJson),
    },
  ], tokenCatalogInterfaceErrorMappings);
  const protocolRoutes = tokenRoutes.extend(
    readRoutes(bindings, [uniswapV2QuoteInterface]),
    uniswapV2InterfaceErrorMappings,
  );
  const nativeRoutes = protocolRoutes.extend([{ method: "POST", mutation: "declared_control", pathPattern: uniswapV4PoolsInterface.http.path,
    successStatus: 200, handler: (context) => invoke(bindings, uniswapV4PoolsCapability, context) }], officialAssetInterfaceErrorMappings);
  return nativeRoutes.extend(
    [stockTokenTradeHistoryInterface, marketAssetsInterface].map((identity) => ({
      method: "POST" as const,
      mutation: "declared_control" as const,
      pathPattern: identity.http.path,
      successStatus: 200 as const,
      maximumResponseBytes: publicReadResponseLimitBytes,
      handler: (context: RouteContext) => invoke(bindings, identity.definition, context),
    })),
    stockTokenTradeHistoryInterfaceErrorMappings,
  ).extend(
    [{
      method: "POST", mutation: "declared_control", pathPattern: poolPricesInterface.http.path,
      successStatus: 200, maximumResponseBytes: publicReadResponseLimitBytes,
      handler: (context) => invoke(bindings, poolPricesInterface.definition, context),
    }],
    poolPricesInterfaceErrorMappings,
  );
};
