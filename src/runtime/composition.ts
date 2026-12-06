import { publishRuntimeShutdownResult } from "./shutdown-results.js";
import { runtimePackageIdentity } from "./package-identity.js";
import { runtimeControlProtocolVersion } from "./runtime-identity.js";
import type { RuntimeShutdownTarget } from "./management-contract.js";
import {createPresentationPublicationKeyOwner, type PresentationPublicationKeyOwner} from "./presentation-publication-key.js";
import { createRegistryOwnerApplication, type RegistryOwnerApplication } from "../registry/application-factory.js";
import { mergeRuntimeSupportManifests } from "./support-manifest.js";
import { createReviewApplication, type ReviewApplication } from "../review/application.js";
import { createGethNativeTransferSource } from "../receipt-activity/geth-transfer-source.js";
import { createMarketPriceApplicationFactory, type MarketPriceOwnerApplication, type MarketPriceReadPort } from "../market-prices/index.js";
import { marketPriceCapabilityIds, poolPricesCapability, marketAssetsCapability } from "../market-prices/contracts.js";
import type { ActiveWalletReadPort } from "../wallet/coordinator.js";
import { createEvmAbiCodec } from "../chain/index.js";
import { createSigningCodec } from "../chain/evm-standard.js";
import { uniswapV4PackageRegistration } from "../protocols/uniswap-v4/register.js";
import { uniswapV4PoolsCapability } from "../protocols/uniswap-v4/pools.js";
import { nativeAssetUnitFor } from "../registry/native-asset.js";
import { createObservationAuthority, sourceReferenceSchema } from "../core/index.js";
import {
  accountAssetCapabilityIds,
  createAccountAssetApplicationFactory,
  type AccountAssetApplication,
  type AccountAssetApplicationPort,
} from "../account-assets/index.js";
import {
  createStockTokenTradeHistoryApplicationFactory,
  createStockTokenTradeHistoryObservationAuthorities,
  type EthereumHistoryArchiveFactory,
  type StockTokenTradeHistoryOwnerApplication,
  type StockTokenTradeHistoryReadCapabilityPort,
} from "../stock-token-trade-history/index.js";
import {CapabilityBindingRegistry, CapabilityRegistry, ObservationAuthorityRegistry, createCanonicalClock, createCapabilityInvocationAuthority, getCapabilityDefinitionSnapshot, parseUtcTimestamp, type AnyReadCapabilityDefinition, type CanonicalClock, type CapabilityBinding, type InvocationBoundaryPorts, type ObservationAuthorityRegistration, type UtcTimestamp} from "../core/index.js";
import {chainReadCapabilities} from "../chain/read-capabilities.js";
import {accountBalanceCapability} from "../account-assets/balance-capability.js";
import {addressInspectCapability, chainStatusCapability, transactionInspectCapability} from "../chain/read-contracts.js";
import {walletConnectionCapability} from "../wallet/connection-capability.js";
import {
  stockTokenTradeHistoryCapability,
  stockTokenTradeHistoryCapabilityIds,
} from "../stock-token-trade-history/contracts.js";
import {
  createProtocolOwnerApplication, createPoolPriceReadPort,
  readProtocolSupportExtension,
  type ProtocolOwnerApplication,
  type ProtocolSupportExtension,
} from "../protocols/index.js";
import { uniswapV2QuoteCapability } from "../protocols/uniswap-v2/index.js";
import {
  createTokenCatalogApplicationFactory,
  type TokenCatalogApplication,
} from "../token-catalog/application-factory.js";
import {
  createRobinhoodOfficialAssetSourceClient,
  type RobinhoodOfficialAssetSourceClient,
} from "../registry/index.js";
import type {
  AccountAssetChainReadPort,
  AddressTargetResolverPort,
  CurrentBlockReadPort,
  ChainInvocationPort,
  OfficialAssetChainReadPort,
  PinnedEvmReadPort,
} from "../chain/index.js";
import type {
  ChainOwnerApplication,
  ChainOwnerApplicationFactory,
  ChainNetworkPorts,
} from "../chain/application.js";
import { createSourcifyContractSourceVerification } from "../intelligence/sourcify.js";
import type { ContractSourceVerificationPort } from "../intelligence/ports.js";
import type {
  InterfaceOwnerApplication,
  InterfaceOwnerApplicationContext,
  InterfaceOwnerApplicationFactory,
} from "../interfaces/application.js";
import {
  tokenCatalogCapabilityIds,
  tokenInspectCapability,
} from "../token-catalog/contracts.js";
import {
  type TokenCatalogConsumerPorts,
  tokenCatalogConsumerPortContract,
  type TokenAdditionChainReadPort,
  type TokenCatalogCoordinatorDependencies,
  type TokenCatalogInspectionPort,
  type TokenCatalogManagementApplicationPort,
  type TokenCatalogQueryApplicationPort,
} from "../token-catalog/ports.js";
import {
  readRuntimeConfiguration,
} from "./configuration.js";
import {
  deriveRuntimeConfigurationMac,
  loadOrCreateControlCredential,
} from "./control-credential.js";
import { ProductDatabase } from "./database.js";
import {
  RuntimeHttpOwner,
  type HttpOwnerApplication,
  type HttpOwnerRootApplication,
  type RuntimeDispatchRequest,
  type RuntimeDispatchResponse,
} from "./http-owner.js";
import {
  createResourceOwnershipScope,
  type OwnedResourceRegistry,
  type ResourceOwnershipScope,
} from "./resource-ownership.js";
import {
  assertRuntimeRouteRegistryDescendant,
  type RuntimeRouteRegistry,
} from "./http-routing.js";
import { normalizeRuntimeError, RuntimeOperationError } from "./errors.js";
import {
  isProcessTerminalRequiredError,
  requireProcessTermination,
  runtimeReleased,
  type RuntimeShutdownOutcome,
} from "./shutdown.js";
import type { RuntimeOwnerSession } from "./owner-session.js";
import {
  ensureOwnerOnlyDirectory,
  runtimePaths,
} from "./paths.js";
import { locateRuntime, type RuntimeLocationSource } from "./runtime-location.js";
import {
  createRpcSourceAuthority,
  createWalletSourceAuthority,
  type WalletSessionSource,
} from "./source-identity.js";
import { assertChainRuntimeSupportManifestExtension, assertAccountAssetRuntimeSupportManifestExtension, assertInterfaceRuntimeSupportManifestExtension, assertProtocolRuntimeSupportManifestExtension, assertStockTokenTradeHistoryRuntimeSupportManifestExtension, assertMarketPriceRuntimeSupportManifestExtension, assertTokenCatalogRuntimeSupportManifestExtension, assertWalletRuntimeSupportManifestExtension, createInitialRuntimeSupportManifest, extendProtocolRuntimeSupportManifest, readRuntimeSupportManifest, type RuntimeSupportManifest } from "./support-manifest.js";
import type {
  ChainCapabilityAuthorityPort,
  ChainReadCapabilityPort,
  RuntimeApplicationContext,
  WalletCapabilityAuthorityPort,
  WalletConnectionReadCapabilityPort,
  WalletPrivateStoreDirectoryPort,
} from "./application-context.js";
import type { PresentationSnapshotStore } from "./presentation-snapshot.js";
import type {
  WalletOwnerApplication,
  WalletOwnerApplicationFactory,
} from "../wallet/application.js";
import type { WalletManagementPort } from "../wallet/contracts.js";
import type { WalletRequestPort } from "../wallet/request-contract.js";
import type { TransactionChainReadPort } from "../chain/transaction-reads.js";

import {ethereumMainnetId} from "../registry/client.js";

const walletConnectionCapabilityId = getCapabilityDefinitionSnapshot(walletConnectionCapability).capabilityId;
const chainReadCapabilityIds = Object.freeze(chainReadCapabilities.map((definition) =>
  getCapabilityDefinitionSnapshot(definition).capabilityId));

export interface WalletOwnerHandoff<ActiveWallet extends object> {
  readonly supportManifest: RuntimeSupportManifest;
  readonly walletConnection: WalletConnectionReadCapabilityPort;
  readonly activeWallet: ActiveWallet;
}

export interface ChainOwnerHandoff {
  readonly additionalNetworks?: ReadonlyMap<string, ChainNetworkPorts>;
  readonly supportManifest: RuntimeSupportManifest;
  readonly addressTargets: AddressTargetResolverPort;
  readonly invocations: ChainInvocationPort;
  readonly chainReads: ChainReadCapabilityPort;
  readonly tokenInspection: TokenCatalogInspectionPort;
  readonly tokenAdditionReads: TokenAdditionChainReadPort;
  readonly officialAssetReads: OfficialAssetChainReadPort;
  readonly accountAssetReads: AccountAssetChainReadPort;
  readonly currentBlockReads: CurrentBlockReadPort;
  readonly protocolReads: PinnedEvmReadPort;
  readonly transactions: TransactionChainReadPort;
}

export interface RegistryOwnerHandoff {
  readonly officialAssets: import("../registry/index.js").OfficialAssetReadPort;
}

export interface ProtocolOwnerHandoff {
  readonly supportExtension: ProtocolSupportExtension;
  readonly uniswapV2Quote: ProtocolOwnerApplication["uniswapV2Quote"];
  readonly uniswapV4Pools: ProtocolOwnerApplication["uniswapV4Pools"];
  readonly ethereumPools?: ProtocolOwnerApplication["uniswapV4Pools"];
  readonly poolPrices: ProtocolOwnerApplication["poolPrices"];
}

export interface TokenCatalogOwnerHandoff extends TokenCatalogConsumerPorts {
  readonly supportManifest: RuntimeSupportManifest;
}

export interface AccountAssetOwnerHandoff {
  readonly supportManifest: RuntimeSupportManifest;
  readonly accountAssets: AccountAssetApplicationPort;
}

export interface StockTokenTradeHistoryOwnerHandoff {
  readonly supportManifest: RuntimeSupportManifest;
  readonly tradeHistory: StockTokenTradeHistoryReadCapabilityPort;
}
export interface MarketPriceOwnerHandoff {
  readonly supportManifest: RuntimeSupportManifest;
  readonly prices: MarketPriceReadPort;
}

interface LocalRuntimeBaseOptions {
  readonly ethereumHistoryArchiveFactory?: EthereumHistoryArchiveFactory;
  readonly onShutdownRequested?: () => void;
  readonly location: RuntimeLocationSource;
  // Runtime configuration input. The data directory comes only from location.
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly now?: () => UtcTimestamp;
  readonly robinhoodOfficialAssetSourceClient?: RobinhoodOfficialAssetSourceClient;
  readonly contractSourceVerificationFactory?: (
    clock: CanonicalClock,
  ) => Readonly<{
    readonly port: ContractSourceVerificationPort;
    readonly observationAuthorityRegistration: ObservationAuthorityRegistration;
  }>;
}

type LocalRuntimeApplicationFactories<
  ActiveWallet extends object,
  WalletOperations extends WalletManagementPort,
> =
  | {
      readonly walletApplicationFactory?: never;
      readonly chainApplicationFactory?: never;
      readonly interfaceApplicationFactory?: never;
    }
  | {
      readonly walletApplicationFactory: WalletOwnerApplicationFactory<ActiveWallet, WalletOperations>;
      readonly chainApplicationFactory?: never;
      readonly interfaceApplicationFactory?: never;
    }
  | {
      readonly walletApplicationFactory: WalletOwnerApplicationFactory<ActiveWallet, WalletOperations>;
      readonly chainApplicationFactory: ChainOwnerApplicationFactory<NoInfer<ActiveWallet>>;
      readonly interfaceApplicationFactory?: never;
    }
  | {
      readonly walletApplicationFactory: WalletOwnerApplicationFactory<ActiveWallet, WalletOperations>;
      readonly chainApplicationFactory: ChainOwnerApplicationFactory<NoInfer<ActiveWallet>>;
      readonly interfaceApplicationFactory: InterfaceOwnerApplicationFactory;
    };

export type LocalRuntimeOptions<
  ActiveWallet extends object,
  WalletOperations extends WalletManagementPort,
> = LocalRuntimeBaseOptions & LocalRuntimeApplicationFactories<ActiveWallet, WalletOperations>;

const systemNow = (): UtcTimestamp => parseUtcTimestamp(new Date().toISOString());

const ensureRuntimeStateDirectory = async (path: string): Promise<void> => {
  try { await ensureOwnerOnlyDirectory(path); }
  catch { throw new RuntimeOperationError("runtime_state_unavailable"); }
};

export const createWalletPrivateStoreDirectoryPort = (
  path: string,
  signal: AbortSignal,
): WalletPrivateStoreDirectoryPort => Object.freeze({
  async ensureDirectory(): Promise<string> {
    if (signal.aborted) throw new RuntimeOperationError("request_aborted");
    await ensureRuntimeStateDirectory(path);
    if (signal.aborted) throw new RuntimeOperationError("request_aborted");
    return path;
  },
});

const runApplicationStage = async <Application extends HttpOwnerApplication, Result>(
  parent: ResourceOwnershipScope,
  factory: (resources: OwnedResourceRegistry) => Promise<Application> | Application,
  validate: (application: Application) => Result,
  signal: AbortSignal,
): Promise<Result> => {
  const stage = createResourceOwnershipScope();
  parent.resources.register(stage);
  try {
    const application = await factory(stage.resources);
    stage.resources.register(application);
    const result = validate(application);
    if (signal.aborted) throw new RuntimeOperationError("request_aborted");
    stage.seal();
    if (stage.size !== 1) throw new TypeError("Application stage retained startup resources.");
    return result;
  } catch (error) {
    stage.seal();
    throw error;
  }
};

export interface ApplicationStageContext extends RuntimeApplicationContext {
  readonly supportBase: RuntimeSupportManifest;
}

export type WalletOwnerApplicationStage<
  ActiveWallet extends object,
  WalletOperations extends WalletManagementPort,
> = (
  context: ApplicationStageContext,
) => Promise<WalletOwnerApplication<ActiveWallet, WalletOperations>> |
  WalletOwnerApplication<ActiveWallet, WalletOperations>;
export type ChainOwnerApplicationStage<ActiveWallet extends object> = (
  context: ApplicationStageContext,
  wallet: WalletOwnerHandoff<ActiveWallet>,
) => Promise<ChainOwnerApplication> | ChainOwnerApplication;
export type ProtocolOwnerApplicationStage<ActiveWallet extends object> = (
  context: ApplicationStageContext,
  chain: ChainOwnerHandoff,
  registry: RegistryOwnerHandoff,
) => Promise<ProtocolOwnerApplication> | ProtocolOwnerApplication;
export type TokenCatalogOwnerApplicationStage<ActiveWallet extends object> = (
  context: ApplicationStageContext,
  chain: ChainOwnerHandoff,
  registry: RegistryOwnerHandoff,
) => Promise<TokenCatalogApplication> | TokenCatalogApplication;
export type AccountAssetOwnerApplicationStage<ActiveWallet extends object> = (
  context: ApplicationStageContext,
  chain: ChainOwnerHandoff,
  tokenCatalog: TokenCatalogOwnerHandoff,
  registry: RegistryOwnerHandoff,
) => Promise<AccountAssetApplication> | AccountAssetApplication;
export type StockTokenTradeHistoryOwnerApplicationStage<ActiveWallet extends object> = (
  context: ApplicationStageContext,
  chain: ChainOwnerHandoff,
  registry: RegistryOwnerHandoff,
) => Promise<StockTokenTradeHistoryOwnerApplication> | StockTokenTradeHistoryOwnerApplication;
export type MarketPriceOwnerApplicationStage = (
  context: ApplicationStageContext,
  chain: ChainOwnerHandoff,
  protocols: ProtocolOwnerHandoff,
  registry: RegistryOwnerHandoff,
) => Promise<MarketPriceOwnerApplication> | MarketPriceOwnerApplication;
export type ReviewOwnerHandoff = Pick<ReviewApplication, "exchange" | "activity" | "signing" | "presentations" | "admitReviewDiscard">;
export type ReviewOwnerApplication = ReviewApplication & HttpOwnerApplication;
export type ReviewOwnerApplicationStage<ActiveWallet extends object> = (
  context: ApplicationStageContext,
  wallet: WalletOwnerHandoff<ActiveWallet>,
  chain: ChainOwnerHandoff,
  registry: RegistryOwnerHandoff,
  walletRequests: WalletRequestPort,
) => Promise<ReviewOwnerApplication> | ReviewOwnerApplication;
export type InterfaceOwnerApplicationStage<
  ActiveWallet extends object,
  WalletOperations extends WalletManagementPort,
> = (
  context: ApplicationStageContext,
  wallet: WalletOwnerHandoff<ActiveWallet>,
  chain: ChainOwnerHandoff,
  protocols: ProtocolOwnerHandoff,
  tokenCatalog: TokenCatalogOwnerHandoff,
  accountAssets: AccountAssetOwnerHandoff,
  tradeHistory: StockTokenTradeHistoryOwnerHandoff,
  prices: MarketPriceOwnerHandoff,
  supportManifest: RuntimeSupportManifest,
  walletOperations: WalletOperations,
  exchange: ReviewOwnerHandoff,
) => Promise<InterfaceOwnerApplication> | InterfaceOwnerApplication;

export type RegistryOwnerApplicationStage = (context: ApplicationStageContext) =>
  Promise<RegistryOwnerApplication> | RegistryOwnerApplication;
export interface OwnerApplicationStages<ActiveWallet extends object, WalletOperations extends WalletManagementPort> {
  readonly wallet: WalletOwnerApplicationStage<ActiveWallet, WalletOperations>;
  readonly chain?: ChainOwnerApplicationStage<ActiveWallet>;
  readonly registry?: RegistryOwnerApplicationStage;
  readonly protocols?: ProtocolOwnerApplicationStage<ActiveWallet>;
  readonly tokenCatalog?: TokenCatalogOwnerApplicationStage<ActiveWallet>;
  readonly accountAssets?: AccountAssetOwnerApplicationStage<ActiveWallet>;
  readonly tradeHistory?: StockTokenTradeHistoryOwnerApplicationStage<ActiveWallet>;
  readonly prices?: MarketPriceOwnerApplicationStage;
  readonly review?: ReviewOwnerApplicationStage<ActiveWallet>;
  readonly interfaces?: InterfaceOwnerApplicationStage<ActiveWallet, WalletOperations>;
}

const snapshotWalletConnection = (
  input: WalletConnectionReadCapabilityPort,
): WalletConnectionReadCapabilityPort => {
  new CapabilityBindingRegistry(new CapabilityRegistry([walletConnectionCapability]), [input.connection]);
  return Object.freeze({ connection: input.connection });
};

const assertBindingProvenance = <Definition extends AnyReadCapabilityDefinition>(
  definition: Definition,
  binding: CapabilityBinding<Definition>,
): void => {
  new CapabilityBindingRegistry(new CapabilityRegistry([definition]), [binding]);
};

const snapshotChainReads = (input: ChainReadCapabilityPort): ChainReadCapabilityPort => {
  assertBindingProvenance(accountBalanceCapability, input.accountBalance);
  assertBindingProvenance(addressInspectCapability, input.addressInspect);
  assertBindingProvenance(chainStatusCapability, input.chainStatus);
  assertBindingProvenance(transactionInspectCapability, input.transactionInspect);
  return Object.freeze({
    accountBalance: input.accountBalance,
    addressInspect: input.addressInspect,
    chainStatus: input.chainStatus,
    transactionInspect: input.transactionInspect,
  });
};

const snapshotStockTokenTradeHistory = (
  input: StockTokenTradeHistoryReadCapabilityPort,
): StockTokenTradeHistoryReadCapabilityPort => {
  assertBindingProvenance(stockTokenTradeHistoryCapability, input.binding);
  if (input.ethereum) assertBindingProvenance(stockTokenTradeHistoryCapability, input.ethereum);
  return Object.freeze({binding: input.binding, ...(input.ethereum && {ethereum: input.ethereum})});
};

const snapshotTokenInspection = (
  input: TokenCatalogInspectionPort,
): TokenCatalogInspectionPort => {
  assertBindingProvenance(tokenInspectCapability, input);
  return input;
};

const snapshotTokenCatalogConsumerPorts = (
  input: TokenCatalogConsumerPorts,
): TokenCatalogConsumerPorts => {
  const assertPort = (
    name: string,
    port: object,
    definition: Readonly<{
      methods: readonly string[];
    }>,
  ): void => {
    const expectedKeys = [...definition.methods].sort();
    const actualKeys = Reflect.ownKeys(port);
    if (
      actualKeys.some((key) => typeof key !== "string") ||
      JSON.stringify(actualKeys.slice().sort()) !== JSON.stringify(expectedKeys) ||
      definition.methods.some((method) => typeof (port as Record<string, unknown>)[method] !== "function")
    ) throw new TypeError(`Token catalog ${name} authority is invalid.`);
  };
  assertPort(
    "account token selection",
    input.accountTokenSelectionStore,
    tokenCatalogConsumerPortContract.accountTokenSelectionStore,
  );
  assertPort(
    "query",
    input.tokenCatalogQueries,
    tokenCatalogConsumerPortContract.tokenCatalogQueries,
  );
  assertPort(
    "management",
    input.tokenCatalogManagement,
    tokenCatalogConsumerPortContract.tokenCatalogManagement,
  );
  return Object.freeze({
    accountTokenSelectionStore: Object.freeze({
      isAccountRetained: (...args: Parameters<TokenCatalogConsumerPorts["accountTokenSelectionStore"]["isAccountRetained"]>) =>
        input.accountTokenSelectionStore.isAccountRetained(...args),
      getState: (...args: Parameters<TokenCatalogConsumerPorts["accountTokenSelectionStore"]["getState"]>) =>
        input.accountTokenSelectionStore.getState(...args),
      getForAccount: (...args: Parameters<TokenCatalogConsumerPorts["accountTokenSelectionStore"]["getForAccount"]>) =>
        input.accountTokenSelectionStore.getForAccount(...args),
      listIncludedForAccount: (...args: Parameters<TokenCatalogConsumerPorts["accountTokenSelectionStore"]["listIncludedForAccount"]>) =>
        input.accountTokenSelectionStore.listIncludedForAccount(...args),
      initializeDefaults: (...args: Parameters<TokenCatalogConsumerPorts["accountTokenSelectionStore"]["initializeDefaults"]>) =>
        input.accountTokenSelectionStore.initializeDefaults(...args),
    }),
    tokenCatalogQueries: Object.freeze({
      getSelection: (...args: Parameters<TokenCatalogQueryApplicationPort["getSelection"]>) =>
        input.tokenCatalogQueries.getSelection(...args),
      listSelections: (...args: Parameters<TokenCatalogQueryApplicationPort["listSelections"]>) =>
        input.tokenCatalogQueries.listSelections(...args),
    }),
    tokenCatalogManagement: Object.freeze({
      prepareReview: (...args: Parameters<TokenCatalogManagementApplicationPort["prepareReview"]>) => input.tokenCatalogManagement.prepareReview(...args),
      getReviewSource: (...args: Parameters<TokenCatalogManagementApplicationPort["getReviewSource"]>) => input.tokenCatalogManagement.getReviewSource(...args),
      discardPreparedReview: (...args: Parameters<TokenCatalogManagementApplicationPort["discardPreparedReview"]>) => input.tokenCatalogManagement.discardPreparedReview(...args),
      review: (request: Parameters<TokenCatalogManagementApplicationPort["review"]>[0]) =>
        input.tokenCatalogManagement.review(request),
      decide: (...args: Parameters<TokenCatalogManagementApplicationPort["decide"]>) =>
        input.tokenCatalogManagement.decide(...args),
      readStoredOperation: (operationId: string) => input.tokenCatalogManagement.readStoredOperation(operationId),
      getOperation: (request: Parameters<TokenCatalogManagementApplicationPort["getOperation"]>[0]) =>
        input.tokenCatalogManagement.getOperation(request),
    }),
  });
};

const assertCapabilityDirectSupport = (
  manifest: RuntimeSupportManifest,
  capabilityIds: readonly string[],
): void => {
  const snapshot = readRuntimeSupportManifest(manifest);
  for (const capabilityId of capabilityIds) {
    if (snapshot.capabilities.find((entry) => entry.capabilityId === capabilityId)?.availability.direct !== "internal") {
      throw new TypeError("Application capability output is absent from its support manifest.");
    }
  }
};

export const composeOwnerApplicationStages = async <ActiveWallet extends object, WalletOperations extends WalletManagementPort,>(context: RuntimeApplicationContext, initialSupportManifest: RuntimeSupportManifest, stages: OwnerApplicationStages<ActiveWallet, WalletOperations>): Promise<HttpOwnerRootApplication & Readonly<{ supportManifest: RuntimeSupportManifest }>> => {
    const applications = createResourceOwnershipScope();
    const cleanupRegistration = context.startupResources.register(applications);
    const walletApplications = createResourceOwnershipScope();
    const dependentApplications = createResourceOwnershipScope();
    applications.resources.register(walletApplications);
    applications.resources.register(dependentApplications);
    let currentRoutes = context.routes;
    let walletApplication: WalletOwnerApplication<ActiveWallet, WalletOperations> | undefined;
    try {
        const walletRoutes = currentRoutes;
        const walletResult = await runApplicationStage(walletApplications, (startupResources) => stages.wallet({
            routes: walletRoutes,
            signal: context.signal,
            startupResources,
            supportBase: initialSupportManifest,
        }), (wallet) => {
            assertRuntimeRouteRegistryDescendant(walletRoutes, wallet.routes);
            assertWalletRuntimeSupportManifestExtension(initialSupportManifest, wallet.supportManifest);
            const walletConnection = snapshotWalletConnection(wallet.walletConnection);
            const activeWallet = wallet.activeWallet;
            const activeWalletType = typeof activeWallet;
            if (activeWallet === null || (activeWalletType !== "object" && activeWalletType !== "function")) {
                throw new TypeError("Active wallet read port must be a reference value.");
            }
            const walletOperations = wallet.walletOperations;
            const walletOperationsType = typeof walletOperations;
            if (walletOperations === null || (walletOperationsType !== "object" && walletOperationsType !== "function")) {
                throw new TypeError("Wallet operation port must be a reference value.");
            }
            const walletRequests = wallet.walletRequests;
            if (typeof walletRequests !== "object" || walletRequests === null ||
                typeof walletRequests.hasPendingRequest !== "function" || typeof walletRequests.startRequest !== "function") {
                throw new TypeError("Wallet transaction authority is unavailable.");
            }
            assertCapabilityDirectSupport(wallet.supportManifest, [walletConnectionCapabilityId]);
            if (context.signal.aborted)
                throw new RuntimeOperationError("request_aborted");
            return Object.freeze({
                application: wallet,
                handoff: Object.freeze({
                    supportManifest: wallet.supportManifest,
                    walletConnection,
                    activeWallet,
                }) satisfies WalletOwnerHandoff<ActiveWallet>,
                walletOperations,
                walletRequests,
            });
        }, context.signal);
        const wallet = walletResult.application;
        walletApplication = wallet;
        const walletHandoff = walletResult.handoff;
        const walletOperations = walletResult.walletOperations;
        const walletRequests = walletResult.walletRequests;
        currentRoutes = wallet.routes;
        const supportParts: RuntimeSupportManifest[] = [wallet.supportManifest];
        let chain: ChainOwnerApplication | undefined;
        let chainHandoff: ChainOwnerHandoff | undefined;
        if (stages.chain !== undefined) {
            const before = currentRoutes;
            const chainResult = await runApplicationStage(dependentApplications, resources => stages.chain!({
                routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest,
            }, walletHandoff), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                assertChainRuntimeSupportManifestExtension(initialSupportManifest, application.supportManifest);
                const additionalNetworks = new Map(application.additionalNetworks);
                const additionalReads = new Map([...additionalNetworks].map(([chainId, network]) => [chainId,
                  Object.freeze({...snapshotChainReads(network.chainReads), tokenInspection: snapshotTokenInspection(network.tokenInspection)})] as const));
                const reads = Object.freeze({...snapshotChainReads(application.chainReads), additionalReads});
                const addressTargets = application.addressTargets;
                const invocations = application.invocations;
                const tokenInspection = snapshotTokenInspection(application.tokenInspection);
                const tokenAdditionReads = application.tokenAdditionReads;
                const officialAssetReads = application.officialAssetReads;
                const accountAssetReads = application.accountAssetReads;
                const currentBlockReads = application.currentBlockReads;
                const protocolReads = application.protocolReads;
                const transactions = application.transactions;
                if (typeof transactions !== "object" || transactions === null ||
                    ["balance", "nonce", "estimateGas", "simulate", "readTransaction", "finality"].some((method) => typeof (transactions as unknown as Record<string, unknown>)[method] !== "function")) {
                    throw new TypeError("Transaction Chain reads are unavailable.");
                }
                if (typeof addressTargets !== "object" || addressTargets === null ||
                    typeof addressTargets.resolve !== "function")
                    throw new TypeError("Address target resolution authority is unavailable.");
                if (typeof tokenAdditionReads !== "object" || tokenAdditionReads === null ||
                    typeof tokenAdditionReads.inspectAndVerifyOfficial !== "function")
                    throw new TypeError("Token addition chain read authority is unavailable.");
                if (typeof invocations !== "object" || invocations === null ||
                    typeof invocations.run !== "function")
                    throw new TypeError("Chain invocation authority is unavailable.");
                if (typeof officialAssetReads !== "object" || officialAssetReads === null ||
                    typeof officialAssetReads.verifyAtBlock !== "function" ||
                    typeof officialAssetReads.verifyManyAtBlock !== "function")
                    throw new TypeError("Official asset chain read authority is unavailable.");
                if (typeof accountAssetReads !== "object" || accountAssetReads === null ||
                    typeof accountAssetReads.readCollectionAtBlock !== "function")
                    throw new TypeError("Account asset chain read authority is unavailable.");
                if (typeof currentBlockReads !== "object" || currentBlockReads === null ||
                    typeof currentBlockReads.resolveCurrentBlock !== "function")
                    throw new TypeError("Current-block read authority is unavailable.");
                if (typeof protocolReads !== "object" || protocolReads === null ||
                    typeof protocolReads.resolveBlock !== "function" ||
                    typeof protocolReads.readRuntimeCode !== "function" ||
                    typeof protocolReads.call !== "function" ||
                    typeof protocolReads.readTokenDecimals !== "function" ||
                    typeof protocolReads.inspectContract !== "function" ||
                    typeof protocolReads.recordConfiguredChain !== "function")
                    throw new TypeError("Pinned EVM read authority is unavailable.");
                assertCapabilityDirectSupport(application.supportManifest, chainReadCapabilityIds);
                if (context.signal.aborted)
                    throw new RuntimeOperationError("request_aborted");
                return Object.freeze({
                    application: application,
                    reads,
                    handoff: Object.freeze({
                        supportManifest: application.supportManifest,
                        addressTargets,
                        invocations,
                        chainReads: reads, additionalNetworks,
                        tokenInspection,
                        tokenAdditionReads,
                        officialAssetReads,
                        accountAssetReads,
                        currentBlockReads,
                        protocolReads,
                        transactions,
                    }) satisfies ChainOwnerHandoff,
                });
            }, context.signal);
            chain = chainResult.application;
            currentRoutes = chain.routes;
            supportParts.push(chain.supportManifest);
            chainHandoff = chainResult.handoff;
        }
        let registry: RegistryOwnerApplication | undefined;
        if (stages.registry !== undefined) {
            registry = await runApplicationStage(dependentApplications, resources => stages.registry!({ routes: currentRoutes, signal: context.signal,
                startupResources: resources, supportBase: initialSupportManifest }), application => {
                if (typeof application.officialAssets !== "object" || application.officialAssets === null ||
                    typeof application.officialAssets.synchronize !== "function" ||
                    typeof application.officialAssets.readStored !== "function" ||
                    typeof application.officialAssets.close !== "function" || typeof application.close !== "function") {
                    throw new TypeError("Registry ownership is unavailable.");
                }
                assertRuntimeRouteRegistryDescendant(currentRoutes, application.routes);
                return application;
            }, context.signal);
            currentRoutes = registry.routes;
        }
        const registryHandoff = registry === undefined ? undefined : Object.freeze({
            officialAssets: Object.freeze({
                synchronize: (signal: AbortSignal) => registry.officialAssets.synchronize(signal),
                readStored: (requireCurrent?: boolean) => registry.officialAssets.readStored(requireCurrent),
            }),
        }) satisfies RegistryOwnerHandoff;
        let tokenCatalog: TokenCatalogApplication | undefined;
        let catalog: TokenCatalogOwnerHandoff | undefined;
        if (stages.tokenCatalog !== undefined) {
            if (chainHandoff === undefined || registryHandoff === undefined)
                throw new TypeError("Token dependencies are unavailable.");
            const before = currentRoutes;
            tokenCatalog = await runApplicationStage(dependentApplications, resources => stages.tokenCatalog!({ routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest }, chainHandoff!, registryHandoff!), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                assertTokenCatalogRuntimeSupportManifestExtension(initialSupportManifest, application.supportManifest);
                const ports = snapshotTokenCatalogConsumerPorts(application);
                assertCapabilityDirectSupport(application.supportManifest, tokenCatalogCapabilityIds);
                return Object.freeze({ ...application, ...ports });
            }, context.signal);
            catalog = Object.freeze({
                supportManifest: tokenCatalog.supportManifest,
                ...snapshotTokenCatalogConsumerPorts(tokenCatalog),
            });
            currentRoutes = tokenCatalog.routes;
            supportParts.push(tokenCatalog.supportManifest);
        }
        let protocolApplication: ProtocolOwnerApplication | undefined;
        let protocolHandoff: ProtocolOwnerHandoff | undefined;
        if (stages.protocols !== undefined) {
            if (chainHandoff === undefined || registryHandoff === undefined)
                throw new TypeError("Protocol dependencies are unavailable.");
            const before = currentRoutes;
            protocolApplication = await runApplicationStage(dependentApplications, resources => stages.protocols!({ routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest }, chainHandoff!, registryHandoff!), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                assertBindingProvenance(uniswapV2QuoteCapability, application.uniswapV2Quote);
                assertBindingProvenance(uniswapV4PoolsCapability, application.uniswapV4Pools);
                return application;
            }, context.signal);
            protocolHandoff = Object.freeze({
                supportExtension: protocolApplication.supportExtension,
                uniswapV2Quote: protocolApplication.uniswapV2Quote,
                uniswapV4Pools: protocolApplication.uniswapV4Pools,
                poolPrices: protocolApplication.poolPrices,
                ...(protocolApplication.ethereumPools && {ethereumPools: protocolApplication.ethereumPools}),
            });
            currentRoutes = protocolApplication.routes;
            supportParts.push(extendProtocolRuntimeSupportManifest(initialSupportManifest, readProtocolSupportExtension(protocolApplication.supportExtension)));
        }
        let accountApplication: AccountAssetApplication | undefined;
        let accountHandoff: AccountAssetOwnerHandoff | undefined;
        if (stages.accountAssets !== undefined) {
            if (chainHandoff === undefined || catalog === undefined || registryHandoff === undefined)
                throw new TypeError("Account dependencies are unavailable.");
            const before = currentRoutes;
            accountApplication = await runApplicationStage(dependentApplications, resources => stages.accountAssets!({ routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest }, chainHandoff!, catalog!, registryHandoff!), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                assertAccountAssetRuntimeSupportManifestExtension(initialSupportManifest, application.supportManifest);
                assertCapabilityDirectSupport(application.supportManifest, accountAssetCapabilityIds);
                return application;
            }, context.signal);
            accountHandoff = Object.freeze({ supportManifest: accountApplication.supportManifest, accountAssets: Object.freeze({ list: (...args: Parameters<AccountAssetApplicationPort["list"]>) => accountApplication!.list(...args) }) });
            currentRoutes = accountApplication.routes;
            supportParts.push(accountApplication.supportManifest);
        }
        let historyApplication: StockTokenTradeHistoryOwnerApplication | undefined;
        let historyHandoff: StockTokenTradeHistoryOwnerHandoff | undefined;
        if (stages.tradeHistory !== undefined) {
            if (chainHandoff === undefined || registryHandoff === undefined)
                throw new TypeError("Trade-history dependencies are unavailable.");
            const before = currentRoutes;
            historyApplication = await runApplicationStage(dependentApplications, resources => stages.tradeHistory!({ routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest }, chainHandoff!, registryHandoff!), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                assertStockTokenTradeHistoryRuntimeSupportManifestExtension(initialSupportManifest, application.supportManifest);
                assertCapabilityDirectSupport(application.supportManifest, stockTokenTradeHistoryCapabilityIds);
                return application;
            }, context.signal);
            historyHandoff = Object.freeze({ supportManifest: historyApplication.supportManifest, tradeHistory: snapshotStockTokenTradeHistory(historyApplication) });
            currentRoutes = historyApplication.routes;
            supportParts.push(historyApplication.supportManifest);
        }
        let prices: MarketPriceOwnerHandoff | undefined;
        if (stages.prices !== undefined) {
            if (chainHandoff === undefined || protocolHandoff === undefined || registryHandoff === undefined)
                throw new TypeError("Price dependencies are unavailable.");
            const before = currentRoutes;
            const application = await runApplicationStage(dependentApplications, resources => stages.prices!({ routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest }, chainHandoff!, protocolHandoff!, registryHandoff!), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                assertMarketPriceRuntimeSupportManifestExtension(initialSupportManifest, application.supportManifest);
                assertCapabilityDirectSupport(application.supportManifest, marketPriceCapabilityIds);
                assertBindingProvenance(poolPricesCapability, application.prices);
                assertBindingProvenance(marketAssetsCapability, application.tokens);
                return application;
            }, context.signal);
            prices = Object.freeze({ supportManifest: application.supportManifest, prices: Object.freeze({ prices: application.prices, tokens: application.tokens, ...(application.ethereum && {ethereum: application.ethereum}) }) });
            currentRoutes = application.routes;
            supportParts.push(application.supportManifest);
        }
        let reviewHandoff: ReviewOwnerHandoff | undefined;
        if (stages.review !== undefined) {
            if (chainHandoff === undefined || registryHandoff === undefined)
                throw new TypeError("Review dependencies are unavailable.");
            const before = currentRoutes;
            const reviewApplication = await runApplicationStage(dependentApplications, resources => stages.review!({ routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest }, walletHandoff, chainHandoff!, registryHandoff!, walletRequests), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                return application;
            }, context.signal);
            currentRoutes = reviewApplication.routes;
            reviewHandoff = Object.freeze({ exchange: reviewApplication.exchange, activity: reviewApplication.activity,
                signing: reviewApplication.signing, presentations: reviewApplication.presentations, admitReviewDiscard: reviewApplication.admitReviewDiscard });
        }
        let composedSupport = mergeRuntimeSupportManifests(initialSupportManifest, supportParts);
        if (stages.interfaces !== undefined) {
            if (chainHandoff === undefined || protocolHandoff === undefined || catalog === undefined || accountHandoff === undefined || historyHandoff === undefined || prices === undefined || reviewHandoff === undefined) {
                throw new TypeError("Interface application dependencies are unavailable.");
            }
            const before = currentRoutes;
            const application = await runApplicationStage(dependentApplications, resources => stages.interfaces!({ routes: before, signal: context.signal, startupResources: resources,
                supportBase: initialSupportManifest }, walletHandoff, chainHandoff!, protocolHandoff!, catalog!, accountHandoff!, historyHandoff!, prices!, composedSupport, walletOperations, reviewHandoff!), application => {
                assertRuntimeRouteRegistryDescendant(before, application.routes);
                assertInterfaceRuntimeSupportManifestExtension(composedSupport, application.supportManifest);
                return application;
            }, context.signal);
            currentRoutes = application.routes;
            composedSupport = application.supportManifest;
        }
        applications.seal();
        let shutdownWork: Promise<RuntimeShutdownOutcome> | undefined;
        const shutdown = (): Promise<RuntimeShutdownOutcome> => {
            if (shutdownWork !== undefined)
                return shutdownWork;
            shutdownWork = Promise.resolve().then(async () => {
                const walletShutdown = wallet.shutdown();
                let dependentFailure: unknown;
                // Review may be draining the last Wallet settlement. A worker
                // containment failure must still reach the process owner.
                const drained = dependentApplications.close().catch((error: unknown) => { dependentFailure = error; });
                let outcome: RuntimeShutdownOutcome;
                try {
                    outcome = await walletShutdown;
                }
                catch (error) {
                    if (isProcessTerminalRequiredError(error)) {
                        throw requireProcessTermination(dependentFailure ?? error.primaryFailure ?? error);
                    }
                    throw error;
                }
                if (outcome.kind === "process_terminal") {
                    if (dependentFailure !== undefined) throw requireProcessTermination(dependentFailure);
                    return outcome;
                }
                await drained;
                if (dependentFailure !== undefined) {
                    throw dependentFailure;
                }
                if (outcome.kind === "released") {
                    await walletApplications.close();
                    await applications.close();
                    return runtimeReleased;
                }
                return outcome;
            });
            return shutdownWork;
        };
        const application = Object.freeze({
            routes: currentRoutes,
            supportManifest: composedSupport,
            shutdown,
            close: async (): Promise<void> => {
                const outcome = await shutdown();
                if (outcome.kind === "process_terminal")
                    throw requireProcessTermination();
            },
        });
        cleanupRegistration.transfer();
        return application;
    }
    catch (startupError) {
        applications.seal();
        try {
            await dependentApplications.close();
            if (walletApplication !== undefined) {
                const outcome = await walletApplication.shutdown();
                if (outcome.kind === "process_terminal") {
                    throw requireProcessTermination(startupError);
                }
            }
            await walletApplications.close();
            await applications.close();
            cleanupRegistration.transfer();
        }
        catch (cleanupError) {
            if (isProcessTerminalRequiredError(cleanupError)) {
                throw cleanupError.primaryFailure === undefined
                    ? requireProcessTermination(startupError)
                    : cleanupError;
            }
            throw new AggregateError([startupError, cleanupError], "Application startup and cleanup failed.");
        }
        throw startupError;
    }
};

export class LocalRuntime {
  readonly #database: ProductDatabase;
  readonly #createHttpOwner: (database: ProductDatabase) => RuntimeHttpOwner;
  readonly #publicationKeys: PresentationPublicationKeyOwner;
  #httpOwner: RuntimeHttpOwner | undefined;
  #databaseClosed = false;
  #stopRequested = false;
  #startPromise: Promise<void> | undefined;
  #stopPromise: Promise<RuntimeShutdownOutcome> | undefined;
  #managementTarget: RuntimeShutdownTarget | undefined;
  readonly #publishShutdown: (target: RuntimeShutdownTarget) => Promise<void>;

  private constructor(
    database: ProductDatabase,
    createHttpOwner: (database: ProductDatabase) => RuntimeHttpOwner,
    publicationKeys: PresentationPublicationKeyOwner,
    publishShutdown: (target: RuntimeShutdownTarget) => Promise<void>,
  ) {
    this.#database = database;
    this.#createHttpOwner = createHttpOwner;
    this.#publicationKeys = publicationKeys;
    this.#publishShutdown = publishShutdown;
  }

  get ownerState(): RuntimeHttpOwner["state"] { return this.#httpOwner?.state ?? "stopped"; }

  presentationPublicationKeys(): PresentationPublicationKeyOwner {
    if (this.#databaseClosed) throw new RuntimeOperationError("runtime_state_unavailable");
    return this.#publicationKeys;
  }

  presentationSnapshotStore(): PresentationSnapshotStore {
    if (this.#databaseClosed) throw new RuntimeOperationError("state_conflict");
    return this.#database.presentationSnapshotStore();
  }

  static async create<
    ActiveWallet extends object = object,
    WalletOperations extends WalletManagementPort = WalletManagementPort,
  >(
    options: LocalRuntimeOptions<ActiveWallet, WalletOperations>,
  ): Promise<LocalRuntime> {
    const environment = options.environment;
    const now = options.now ?? systemNow;
    // Configuration failures precede data-directory failures.
    const configuration = readRuntimeConfiguration(environment);
    const initialSupportManifest = createInitialRuntimeSupportManifest(configuration.chain);
    const location = locateRuntime(options.location, environment);
    const paths = runtimePaths(location.dataDirectory);
    const walletApplicationFactory = options.walletApplicationFactory;
    const chainApplicationFactory = options.chainApplicationFactory;
    const interfaceApplicationFactory = options.interfaceApplicationFactory;
    const robinhoodOfficialAssetSourceClient =
      options.robinhoodOfficialAssetSourceClient;
    const contractSourceVerificationFactory =
      options.contractSourceVerificationFactory;
    if ((walletApplicationFactory === undefined && (chainApplicationFactory !== undefined || interfaceApplicationFactory !== undefined)) ||
      (chainApplicationFactory === undefined && interfaceApplicationFactory !== undefined)) {
      throw new TypeError("Owner application factories must form a dependency prefix.");
    }
    await ensureRuntimeStateDirectory(paths.dataDirectory);
    const credential = await loadOrCreateControlCredential(paths.dataDirectory, paths.controlCredential);
    const configurationMac = deriveRuntimeConfigurationMac(credential, configuration);
    let runtime!: LocalRuntime;
    const createHttpOwner = (database: ProductDatabase): RuntimeHttpOwner => {
      const ownerStore = database.ownerStore();
      const walletProjection = database.walletStore();
      const profile = ownerStore.readProfile();
      const clock = createCanonicalClock(now);
      const contractSourceVerification = contractSourceVerificationFactory === undefined
        ? createSourcifyContractSourceVerification({ clock })
        : contractSourceVerificationFactory(clock);
      const walletSource = createWalletSourceAuthority({ credential, profileId: profile.profileId, clock });
      const stockTokenTradeHistorySources =
        createStockTokenTradeHistoryObservationAuthorities(clock);
      const createNetworkScope = (rpc: typeof configuration.rpc) => {
        const chainId = rpc.chain.chainId;
        const unit = nativeAssetUnitFor(chainId);
        if (!unit) throw new TypeError("Unsupported native asset.");
        const sourceAuthority = createRpcSourceAuthority({ credential, endpoint: rpc.endpoint, clock });
        const nativeUnitAuthority = createObservationAuthority({
          clock, sourceClass: "official_document", owner: "Native asset definition",
          reference: sourceReferenceSchema.parse({ kind: "public", sourceId: "native-ether-definition", uri: unit.chainSource }),
        });
        const chainAuthorities = [
          sourceAuthority.observationAuthority, contractSourceVerification.observationAuthorityRegistration, nativeUnitAuthority,
          ...(rpc === configuration.rpc ? [stockTokenTradeHistorySources.officialAsset, stockTokenTradeHistorySources.archive] : []),
        ];
        const invocationAuthority = createCapabilityInvocationAuthority(clock, chainId);
        const chainPorts = Object.freeze({ observations: new ObservationAuthorityRegistry(clock, chainAuthorities) });
        const createSessionPorts = (session: WalletSessionSource): InvocationBoundaryPorts => ({
          observations: new ObservationAuthorityRegistry(clock, [...chainAuthorities, session.observationAuthority]),
        });
        const bootstrap = Object.freeze({
          configuration: rpc, sourceAuthority, contractSourceVerification: contractSourceVerification.port,
          capabilityAuthority: Object.freeze({clock, invocationAuthority, invocationPorts: chainPorts}),
        });
        return {bootstrap, chainAuthorities, nativeUnitAuthority, invocationAuthority, chainPorts, createSessionPorts};
      };
      const primary = createNetworkScope(configuration.rpc);
      const { invocationAuthority, chainPorts, nativeUnitAuthority } = primary;
      const additional = configuration.ethereumRpc ? [createNetworkScope(configuration.ethereumRpc)] : [];
      const ethereumMarketScope = {
        invocationAuthority: additional[0]?.invocationAuthority ?? createCapabilityInvocationAuthority(clock, ethereumMainnetId),
        invocationPorts: additional[0]?.chainPorts ?? {observations: new ObservationAuthorityRegistry(clock, [])},
      };
      const walletCapabilityAuthority: WalletCapabilityAuthorityPort = Object.freeze({
        clock,
        invocationAuthority,
        createInvocationPorts(session?: WalletSessionSource): InvocationBoundaryPorts {
          const authorities = [walletSource.sdkStoreAuthority];
          if (session !== undefined) authorities.push(session.observationAuthority);
          return Object.freeze({ observations: new ObservationAuthorityRegistry(clock, authorities) });
        },
      });
      const walletStage: WalletOwnerApplicationStage<ActiveWallet, WalletOperations> | undefined =
        walletApplicationFactory === undefined
          ? undefined
          : ({ routes, signal, startupResources }) => walletApplicationFactory({
            routes,
            signal,
            startupResources,
            supportManifest: initialSupportManifest,
            wallet: Object.freeze({
              configuration: configuration.wallet,
              privateStoreDirectory: createWalletPrivateStoreDirectoryPort(
                paths.walletConnectDirectory,
                signal,
              ),
              projection: walletProjection,
              operations: database.walletOperationStore(),
              reviews: database.walletReviewStore(),
              sourceAuthority: walletSource,
              capabilityAuthority: walletCapabilityAuthority,
            }),
          });
      const chainStage: ChainOwnerApplicationStage<ActiveWallet> | undefined = chainApplicationFactory === undefined
        ? undefined
        : ({ routes, signal, startupResources }, wallet) => chainApplicationFactory({
          routes, signal, startupResources, supportManifest: initialSupportManifest,
          walletConnection: wallet.walletConnection, activeWallet: wallet.activeWallet,
          chain: primary.bootstrap,
          ...(additional.length > 0 && {additionalChains: additional.map(scope => scope.bootstrap)}),
        });
      const protocolStage: ProtocolOwnerApplicationStage<ActiveWallet> | undefined =
        chainStage === undefined
          ? undefined
          : ({ routes }, chain, registry) => createProtocolOwnerApplication({
            ethereumScope: ethereumMarketScope,
            officialAssets: registry.officialAssets,
            officialAssetObservationAuthority: stockTokenTradeHistorySources.officialAsset,
            routes,
            invocations: chain.invocations,
            reads: chain.protocolReads,
            invocationAuthority,
            invocationPorts: chainPorts,
          });
      const registryStage: RegistryOwnerApplicationStage | undefined = chainStage === undefined ? undefined :
        ({ routes, signal, startupResources }) => createRegistryOwnerApplication({
          routes, signal, startupResources,
          source: robinhoodOfficialAssetSourceClient ?? createRobinhoodOfficialAssetSourceClient(),
          store: database.officialAssetSnapshotStore(),
        });
      const tokenCatalogStage: TokenCatalogOwnerApplicationStage<ActiveWallet> | undefined = chainStage === undefined ? undefined :
        ({ routes, signal, startupResources }, chain, registry) => createTokenCatalogApplicationFactory({
          routes, signal, startupResources, supportManifest: initialSupportManifest,
          addressTargets: chain.addressTargets, additionChainReads: chain.tokenAdditionReads,
          ...(chain.additionalNetworks && {additionalNetworks: new Map([...chain.additionalNetworks].map(([chainId, network]) =>
            [chainId, {addressTargets: network.addressTargets, additionChainReads: network.tokenAdditionReads}]))}),
          officialAssets: registry.officialAssets, store: database.tokenCatalogStore(),
          readStore: database.tokenCatalogReadStore(), accountTokenSelectionStore: database.accountTokenSelectionStore(),clock,
        });
      const accountAssetStage: AccountAssetOwnerApplicationStage<ActiveWallet> | undefined =
        tokenCatalogStage === undefined
          ? undefined
          : ({ routes, signal, startupResources }, chain, tokenCatalog, registry) =>
            createAccountAssetApplicationFactory({
              routes,
              supportManifest: initialSupportManifest,
              addressTargets: chain.addressTargets,
              ...(chain.additionalNetworks && {additionalNetworks: chain.additionalNetworks}),
              selections: tokenCatalog.accountTokenSelectionStore,
              officialAssets: registry.officialAssets,
              chainInvocations: chain.invocations,
              officialAssetReads: chain.officialAssetReads,
              currentBlockReads: chain.currentBlockReads,
              chainReads: chain.accountAssetReads,
              clock,
              signal,
              startupResources,
            });
      const stockTokenTradeHistoryStage: StockTokenTradeHistoryOwnerApplicationStage<ActiveWallet> | undefined =
        chainStage === undefined
          ? undefined
          : ({ routes, startupResources }, chain, registry) => {
            const network = chain.additionalNetworks?.get(ethereumMainnetId);
            return createStockTokenTradeHistoryApplicationFactory({
              routes,
              supportManifest: initialSupportManifest,
              ethereumHistory: {
                clock,
                invocationAuthority: ethereumMarketScope.invocationAuthority,
                authorities: additional[0]?.chainAuthorities ?? [],
                ...(options.ethereumHistoryArchiveFactory && {createArchive: options.ethereumHistoryArchiveFactory}),
                ...(network && additional[0] && {reads: {
                  currentBlockReads: network.currentBlockReads,
                  protocolReads: network.protocolReads,
                  nativeUnitAuthority: additional[0].nativeUnitAuthority,
                }}),
              },
              chainInvocations: chain.invocations,
              currentBlockReads: chain.currentBlockReads,
              officialAssetReads: chain.officialAssetReads,
              protocolReads: chain.protocolReads,
              officialAssets: registry.officialAssets,
              invocationAuthority,
              invocationPorts: chainPorts,
              officialAssetObservationAuthority: stockTokenTradeHistorySources.officialAsset,
              archiveObservationAuthority: stockTokenTradeHistorySources.archive,
              now: () => new Date(now()),
              startupResources,
            });
          };
      const priceStage: MarketPriceOwnerApplicationStage | undefined = chainStage === undefined ? undefined :
        ({ routes, signal, startupResources }, chain, protocols, registry) => {
          const network = chain.additionalNetworks?.get(ethereumMainnetId);
          return createMarketPriceApplicationFactory({
            ethereumNetwork: {...ethereumMarketScope, ...(network && {reads: {
              currentBlockReads: network.currentBlockReads, protocolReads: network.protocolReads,
              poolReads: createPoolPriceReadPort(network.protocolReads),
            }})},
            routes, ownerSignal: signal, startupResources, supportManifest: initialSupportManifest, clock,
            chainInvocations: chain.invocations, currentBlockReads: chain.currentBlockReads,
            officialAssetReads: chain.officialAssetReads, protocolReads: chain.protocolReads,
            poolReads: protocols.poolPrices, officialAssets: registry.officialAssets,
            officialAssetObservationAuthority: stockTokenTradeHistorySources.officialAsset,
            invocationAuthority, invocationPorts: chainPorts,
          });
        };
      const reviewStage: ReviewOwnerApplicationStage<ActiveWallet> | undefined = chainStage === undefined ? undefined :
        ({ routes, startupResources }, wallet, chain, registry, walletRequests) => {
          if (!("capture" in wallet.activeWallet) || typeof wallet.activeWallet.capture !== "function" ||
              !("resolveAccount" in wallet.activeWallet) || typeof wallet.activeWallet.resolveAccount !== "function" ||
              !("validateBoundAccount" in wallet.activeWallet) || typeof wallet.activeWallet.validateBoundAccount !== "function" ||
              !("assertBoundAccountCurrent" in wallet.activeWallet) || typeof wallet.activeWallet.assertBoundAccountCurrent !== "function") {
            throw new TypeError("Exchange requires the canonical active Wallet capture port.");
          }
          const codec = createEvmAbiCodec();
          const activeWallet = wallet.activeWallet as unknown as ActiveWalletReadPort;
          const primaryChain = {clock, invocationAuthority, reads: chain.protocolReads, transactions: chain.transactions, chainInvocations: chain.invocations};
          const deployment = uniswapV4PackageRegistration.createExchangeDeployment({
            ...primaryChain, officialAssets: registry.officialAssets, officialAssetReads: chain.officialAssetReads,
            officialAssetObservationAuthority: stockTokenTradeHistorySources.officialAsset,
            evm: uniswapV4PackageRegistration.createNativeOperations(codec),
          });
          const application = createReviewApplication({
            clock, activeWallet, signingCodec: createSigningCodec(), walletRequests, ledger: database.transactionLedgerStore(),
            networks: [{codec, nativeUnitAuthority, chain: {...primaryChain, invocationPorts: chainPorts},
              execution: {deployment, createInvocationPorts: primary.createSessionPorts}},
            ...additional.map(({bootstrap, nativeUnitAuthority, createSessionPorts}) => {
              const network = chain.additionalNetworks?.get(bootstrap.configuration.chain.chainId);
              if (!network) throw new TypeError("Configured receipt network is unavailable.");
              const receiptNetwork = {codec, nativeUnitAuthority, chain: {...bootstrap.capabilityAuthority,
                chainInvocations: chain.invocations, reads: network.protocolReads, transactions: network.transactions}};
              if (bootstrap.configuration.chain.chainId !== ethereumMainnetId || configuration.ethereumRpc?.swapTrace !== "flatCallTracer") {
                return receiptNetwork;
              }
              const transfers = createGethNativeTransferSource(bootstrap);
              const ethereumDeployment = uniswapV4PackageRegistration.createEthereumExchangeDeployment({
                clock, reads: network.protocolReads, transactions: network.transactions, nativeUnitAuthority, codec,
              });
              return {...receiptNetwork, nativeTransfers: transfers,
                execution: {deployment: ethereumDeployment, createInvocationPorts: createSessionPorts}};
            })],
          });
          return Object.freeze({ ...application, routes });
        };
      const interfaceStage: InterfaceOwnerApplicationStage<ActiveWallet, WalletOperations> | undefined =
        interfaceApplicationFactory === undefined
          ? undefined
          : (
              { routes, signal, startupResources },
              wallet,
              chain,
              protocols,
              tokenCatalog,
              accountAssets,
              tradeHistory,
              prices,
              supportManifest,
              walletOperations,
              exchange,
            ) => interfaceApplicationFactory({
                routes,
                signal,
                startupResources,
                supportManifest,
                uniswapV2Quote: protocols.uniswapV2Quote,
                walletConnection: wallet.walletConnection,
                walletOperations,
                exchange: exchange.exchange,
                activity: exchange.activity,
                signing: exchange.signing,
                reviewPresentations: exchange.presentations,
                admitReviewDiscard: exchange.admitReviewDiscard,
                cardStore: database.presentationCardStore(),
                snapshots: database.presentationSnapshotStore(),
                clock,
                uniswapV4Pools: protocols.uniswapV4Pools,
                ...(protocols.ethereumPools && {ethereumPools: protocols.ethereumPools}),
                chainReads: chain.chainReads,
                tokenInspection: chain.tokenInspection,
                accountAssets: accountAssets.accountAssets,
                tradeHistory: tradeHistory.tradeHistory,
                prices: prices.prices,
                tokenCatalogQueries: tokenCatalog.tokenCatalogQueries,
                tokenCatalogManagement: tokenCatalog.tokenCatalogManagement,
              });
      const stages: OwnerApplicationStages<ActiveWallet, WalletOperations> | undefined = walletStage === undefined ? undefined : {
        wallet: walletStage,
        ...(chainStage === undefined ? {} : { chain: chainStage }),
        ...(registryStage === undefined ? {} : { registry: registryStage }),
        ...(protocolStage === undefined ? {} : { protocols: protocolStage }),
        ...(tokenCatalogStage === undefined ? {} : { tokenCatalog: tokenCatalogStage }),
        ...(accountAssetStage === undefined ? {} : { accountAssets: accountAssetStage }),
        ...(stockTokenTradeHistoryStage === undefined ? {} : { tradeHistory: stockTokenTradeHistoryStage }),
        ...(priceStage === undefined ? {} : { prices: priceStage }),
        ...(reviewStage === undefined ? {} : { review: reviewStage }),
        ...(interfaceStage === undefined ? {} : { interfaces: interfaceStage }),
      };
      const applicationFactory = stages === undefined
        ? undefined
        : (context: RuntimeApplicationContext) => composeOwnerApplicationStages(
          context,
          initialSupportManifest,
          stages,
        );
      return new RuntimeHttpOwner({
        endpoint: location.endpoint,
        ownerStore,
        credential,
        configurationMac,
        now,
        ...(options.onShutdownRequested === undefined ? {} : { onShutdownRequested: (target: RuntimeShutdownTarget) => {
          runtime.#managementTarget = target;
          options.onShutdownRequested!();
        } }),
        onPortOwnershipAcquired: () => {
          database.configuredChainStore().insertConfiguredChainIfAbsent(configuration.chain.chainId);
          if (configuration.ethereumRpc !== undefined) {
            database.configuredChainStore().insertConfiguredChainIfAbsent(configuration.ethereumRpc.chain.chainId);
          }
        },
        ...(applicationFactory === undefined ? {} : { applicationFactory }),
      });
    };
    const database = await ProductDatabase.open(paths.database, parseUtcTimestamp(now()));
    runtime = new LocalRuntime(database, createHttpOwner,
      createPresentationPublicationKeyOwner({credential, profileId: database.ownerStore().readProfile().profileId}),
      target => publishRuntimeShutdownResult({ directory: paths.dataDirectory, credential, record: {
        ...target, configurationMac, packageName: runtimePackageIdentity.name, packageVersion: runtimePackageIdentity.version,
        controlProtocolVersion: runtimeControlProtocolVersion, outcome: "released",
      } }));
    return runtime;
  }

  async startExclusive(): Promise<boolean> {
    if (this.#stopRequested || this.#databaseClosed || this.#httpOwner !== undefined) throw new RuntimeOperationError("state_conflict");
    this.#httpOwner = this.#createHttpOwner(this.#database);
    return this.#httpOwner.startExclusive();
  }

  start(): Promise<void> {
    if (this.#startPromise !== undefined) return this.#startPromise;
    if (this.#stopRequested || this.#databaseClosed) {
      return Promise.reject(new RuntimeOperationError("state_conflict"));
    }
    let resolveTracked!: () => void;
    let rejectTracked!: (error: unknown) => void;
    const tracked = new Promise<void>((resolve, reject) => {
      resolveTracked = resolve;
      rejectTracked = reject;
    });
    this.#startPromise = tracked;
    void (async () => {
      try {
        const owner = this.#httpOwner ?? this.#createHttpOwner(this.#database);
        this.#httpOwner = owner;
        await owner.start();
        if (this.#startPromise === tracked) this.#startPromise = undefined;
        resolveTracked();
      } catch (error) {
        if (this.#startPromise === tracked) this.#startPromise = undefined;
        rejectTracked(normalizeRuntimeError(error));
      }
    })();
    return tracked;
  }

  dispatchRuntimeRequest(request: RuntimeDispatchRequest): Promise<RuntimeDispatchResponse> {
    const owner = this.#httpOwner;
    return owner === undefined
      ? Promise.reject(new RuntimeOperationError("state_conflict"))
      : owner.dispatchRuntimeRequest(request);
  }

  openOwnerSession(signal?: AbortSignal): Promise<RuntimeOwnerSession> {
    const owner = this.#httpOwner;
    return owner === undefined
      ? Promise.reject(new RuntimeOperationError("state_conflict"))
      : owner.openOwnerSession(signal);
  }

  stop(): Promise<RuntimeShutdownOutcome> {
    if (this.#stopPromise !== undefined) return this.#stopPromise;
    let resolveTracked!: (outcome: RuntimeShutdownOutcome) => void;
    let rejectTracked!: (error: unknown) => void;
    const tracked = new Promise<RuntimeShutdownOutcome>((resolve, reject) => {
      resolveTracked = resolve;
      rejectTracked = reject;
    });
    this.#stopPromise = tracked;
    this.#stopRequested = true;
    void this.#stopInternal().then(
      (outcome) => {
        if (this.#stopPromise === tracked) this.#stopPromise = undefined;
        resolveTracked(outcome);
      },
      (error: unknown) => {
        if (this.#stopPromise === tracked) this.#stopPromise = undefined;
        rejectTracked(error);
      },
    );
    return tracked;
  }

  async #stopInternal(): Promise<RuntimeShutdownOutcome> {
    try {
      const owner = this.#httpOwner;
      const shutdown = owner === undefined
        ? undefined
        : await owner.closeApplication();
      if (shutdown?.outcome.kind === "process_terminal") {
        return shutdown.outcome;
      }
      if (!this.#databaseClosed) {
        this.#database.close();
        this.#databaseClosed = true;
      }
      if (owner !== undefined && shutdown !== undefined && "permit" in shutdown) {
        await owner.releaseListener(shutdown.permit);
      }
      if (this.#managementTarget !== undefined) await this.#publishShutdown(this.#managementTarget);
      return runtimeReleased;
    } catch (error) {
      if (isProcessTerminalRequiredError(error)) throw error;
      throw normalizeRuntimeError(error);
    }
  }
}
