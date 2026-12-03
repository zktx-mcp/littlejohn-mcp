import {chainReadCapabilities} from "./read-capabilities.js";
import {getCapabilityDefinitionSnapshot} from "../core/index.js";
import { extendChainRuntimeSupportManifest, type RuntimeSupportManifest } from "../runtime/support-manifest.js";
import { readConfiguredRpcEndpoint } from "../runtime/configuration.js";
import type {
  ChainOwnerApplicationContext,
  ChainReadCapabilityPort,
} from "../runtime/application-context.js";
import type {
  TokenAdditionChainReadPort,
  TokenCatalogInspectionPort,
} from "../token-catalog/ports.js";
import type { HttpOwnerApplication } from "../runtime/http-owner.js";
import type { ActiveWalletReadPort } from "../wallet/coordinator.js";
import {
  createAddressTargetResolver,
  type AddressTargetResolverPort,
} from "./address-target.js";
import { createErc20CallEncoder, type Erc20CallEncoder } from "./evm-standard.js";
import { createAccountAssetChainReadPort } from "./account-assets.js";
import { createCurrentBlockReadPort } from "./canonical-block.js";
import { createChainReadService } from "./handlers.js";
import {
  createChainInvocationLifecycle,
  type ChainInvocationPort,
} from "./invocation-lifecycle.js";
import { createOfficialAssetChainReadPort } from "./official-assets.js";
import {
  createPinnedEvmReadPort,
  type PinnedEvmReadPort,
} from "./protocol-reads.js";
import { createBoundedRpcRequester, type RpcRequester } from "./rpc.js";
import { createTokenInspectionService } from "./token-inspection.js";
import { createTransactionChainReadPort, type TransactionChainReadPort } from "./transaction-reads.js";

const internalReadAvailability = Object.freeze({
  overall: "internal" as const,
  direct: "internal" as const,
  http: "unavailable" as const,
  mcp: "unavailable" as const,
  cli: "unavailable" as const,
});

export type ChainRpcRequesterFactory = (url: string) => RpcRequester;
export type ChainErc20CallEncoderFactory = () => Promise<Erc20CallEncoder>;

export interface ChainNetworkPorts {
  readonly addressTargets: AddressTargetResolverPort;
  readonly chainReads: ChainReadCapabilityPort;
  readonly tokenInspection: TokenCatalogInspectionPort;
  readonly tokenAdditionReads: TokenAdditionChainReadPort;
  readonly officialAssetReads: ReturnType<typeof createOfficialAssetChainReadPort>;
  readonly accountAssetReads: ReturnType<typeof createAccountAssetChainReadPort>;
  readonly currentBlockReads: ReturnType<typeof createCurrentBlockReadPort>;
  readonly protocolReads: PinnedEvmReadPort;
  readonly transactions: TransactionChainReadPort;
}
export interface ChainOwnerApplication extends HttpOwnerApplication, ChainNetworkPorts {
  readonly additionalNetworks?: ReadonlyMap<string, ChainNetworkPorts>;
  readonly supportManifest: RuntimeSupportManifest;
  readonly invocations: ChainInvocationPort;
}

export type ChainOwnerApplicationFactory<ActiveWallet extends object> = (
  context: ChainOwnerApplicationContext<ActiveWallet>,
) => Promise<ChainOwnerApplication> | ChainOwnerApplication;

export const extendChainSupportManifest = (
  parent: RuntimeSupportManifest,
): RuntimeSupportManifest => extendChainRuntimeSupportManifest(parent, {
  registrations: [],
  changes: chainReadCapabilities.map((definition) => ({
    capabilityId: getCapabilityDefinitionSnapshot(definition).capabilityId,
    availability: internalReadAvailability,
  })),
});

export const createChainOwnerApplicationFactory = (
  createRequester: ChainRpcRequesterFactory,
  createEncoder: ChainErc20CallEncoderFactory,
): ChainOwnerApplicationFactory<ActiveWalletReadPort> => {
  if (typeof createRequester !== "function" || typeof createEncoder !== "function") {
    throw new TypeError("Chain application factories are invalid.");
  }
  return async (context): Promise<ChainOwnerApplication> => {
    const encoder = await createEncoder();
    if (
      typeof encoder !== "object" ||
      encoder === null ||
      typeof encoder.balanceOf !== "function" ||
      typeof encoder.decimals !== "function" ||
      typeof encoder.name !== "function" ||
      typeof encoder.symbol !== "function" ||
      typeof encoder.totalSupply !== "function"
    ) {
      throw new TypeError("ERC-20 call encoder is invalid.");
    }
    const lifecycle = createChainInvocationLifecycle(context.signal);
    const createNetwork = (chain: ChainOwnerApplicationContext<ActiveWalletReadPort>["chain"]) => {
      const networkContext = { ...context, chain };
      const rpc = createRequester(
        readConfiguredRpcEndpoint(chain.configuration.endpoint).exactUri,
      );
      if (typeof rpc !== "object" || rpc === null || typeof rpc.request !== "function") {
        throw new TypeError("Chain RPC requester is invalid.");
      }
      const addressTargets = createAddressTargetResolver({
        chainId: chain.configuration.chain.chainId,
        activeWallet: context.activeWallet,
      });
      const service = createChainReadService({
        context: networkContext,
        rpc,
        encoder,
        lifecycle,
        addressTargets,
      });
      const officialAssetReads = createOfficialAssetChainReadPort({
        rpc,
        chainId: chain.configuration.chain.chainId,
        lifecycle,
      });
      const tokenInspection = createTokenInspectionService({
        context: networkContext,
        rpc,
        encoder,
        lifecycle,
        officialAssetReads,
      });
      const accountAssetReads = createAccountAssetChainReadPort({
        rpc,
        encoder,
        chainId: chain.configuration.chain.chainId,
        lifecycle,
      });
      const currentBlockReads = createCurrentBlockReadPort({
        rpc,
        chainId: chain.configuration.chain.chainId,
        lifecycle,
      });
      const protocolReads = createPinnedEvmReadPort({
        rpc,
        chainId: chain.configuration.chain.chainId,
        lifecycle,
        erc20Encoder: encoder,
        contractSourceVerification: chain.contractSourceVerification,
        observationAuthority: chain.sourceAuthority.observationAuthority,
      });
      const transactions = createTransactionChainReadPort({ rpc, lifecycle, chainId: chain.configuration.chain.chainId,
        observationAuthority: chain.sourceAuthority.observationAuthority });
      return Object.freeze({
        addressTargets, chainReads: service.chainReads, tokenInspection: tokenInspection.binding,
        tokenAdditionReads: tokenInspection.additionReads, officialAssetReads, accountAssetReads,
        currentBlockReads, protocolReads, transactions,
      });
    };
    try {
      const primary = createNetwork(context.chain);
      const additionalNetworks = new Map<string, ChainNetworkPorts>();
      for (const chain of context.additionalChains ?? []) {
        const network = createNetwork(chain);
        additionalNetworks.set(chain.configuration.chain.chainId, network);
      }
      return Object.freeze({
        ...primary,
        routes: context.routes, supportManifest: extendChainSupportManifest(context.supportManifest),
        invocations: Object.freeze({run: lifecycle.run}),
        ...(additionalNetworks.size > 0 && {additionalNetworks}),
        close: () => lifecycle.close(),
      });
    } catch (error) {
      await lifecycle.close();
      throw error;
    }
  };
};

export const createChainOwnerApplication = createChainOwnerApplicationFactory(
  (url) => createBoundedRpcRequester({ url }),
  createErc20CallEncoder,
);
