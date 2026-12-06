import type {
  ChainOwnerApplicationContext,
  ChainOwnerBootstrapPort,
  ChainReadCapabilityPort,
  RuntimeApplicationContext,
  WalletConnectionReadCapabilityPort,
  WalletOwnerApplicationContext,
  WalletOwnerBootstrapPort,
  WalletPrivateStoreDirectoryPort,
} from "../../src/runtime/application-context.js";
import type {
  ChainOwnerHandoff,
  LocalRuntimeOptions,
  TokenCatalogOwnerHandoff,
  WalletOwnerHandoff,
} from "../../src/runtime/composition.js";
import type {
  ChainOwnerApplicationFactory,
} from "../../src/chain/application.js";
import type {
  InterfaceOwnerApplicationContext,
  InterfaceOwnerApplicationFactory,
} from "../../src/interfaces/application.js";
import type {
  WalletOwnerApplication,
  WalletOwnerApplicationFactory,
} from "../../src/wallet/application.js";
import type { WalletManagementPort } from "../../src/wallet/contracts.js";
import type {ActiveWalletReadPort} from "../../src/wallet/coordinator.js";
import type {WalletBoundAccountReference} from "../../src/wallet/bound-account-contract.js";
import type {WalletAccountSelectionPort} from "../../src/wallet/account-selection-contract.js";
import type {WalletConnectionData} from "../../src/wallet/connection-contract.js";
import type {
  RuntimeChainConfiguration,
  RuntimeConfiguration,
  RuntimeRpcConfiguration,
} from "../../src/runtime/configuration.js";
import type {
  WalletConnectConfiguration,
} from "../../src/wallet/walletconnect-configuration.js";
import type { LocalRuntime, RuntimeLocationSource, WalletSessionSource } from "../../src/runtime/index.js";
import {
  acquireOwnerOnlyStateFileLease,
  type OwnerOnlyStateFileSize,
} from "../../src/runtime/paths.js";
import { tokenCatalogConsumerPortContract } from "../../src/token-catalog/ports.js";
import type {
  TokenCatalogApplicationDependencies,
  TokenCatalogManagementApplicationPort,
  TokenCatalogQueryApplicationPort,
} from "../../src/token-catalog/ports.js";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type Assert<Value extends true> = Value;
type AssertFalse<Value extends false> = Value;
type ConsumerPortKeys<Definition> = Definition extends Readonly<{
  methods: readonly (infer Method extends string)[];
}> ? Method : never;

interface TestWalletOperations extends WalletManagementPort {
  readOperation(): unknown;
}

interface TestActiveWallet {
  capture(): unknown;
}

interface OtherActiveWallet {
  read(): unknown;
}

type TestWalletApplicationFactory = WalletOwnerApplicationFactory<TestActiveWallet, TestWalletOperations>;
type TestChainApplicationFactory = ChainOwnerApplicationFactory<TestActiveWallet>;
type TestInterfaceApplicationFactory = InterfaceOwnerApplicationFactory;

type _WalletContextKeys = Assert<Equal<
  keyof WalletOwnerApplicationContext,
  "routes" | "signal" | "startupResources" | "supportManifest" | "wallet"
>>;
type _RuntimeApplicationContextKeys = Assert<Equal<
  keyof RuntimeApplicationContext,
  "routes" | "signal" | "startupResources"
>>;
type _ChainContextKeys = Assert<Equal<
  keyof ChainOwnerApplicationContext<TestActiveWallet>,
  "routes" | "signal" | "startupResources" | "supportManifest" | "walletConnection" | "activeWallet" | "chain" | "additionalChains"
>>;
type _ChainActiveWallet = Assert<Equal<
  ChainOwnerApplicationContext<TestActiveWallet>["activeWallet"],
  TestActiveWallet
>>;
type _InterfaceContextKeys = Assert<Equal<
  keyof InterfaceOwnerApplicationContext,
  "routes" | "signal" | "startupResources" | "supportManifest" | "walletConnection" | "walletOperations" |
  "chainReads" | "uniswapV2Quote" | "tokenInspection" | "tokenCatalogQueries" | "tokenCatalogManagement" |
  "accountAssets" | "tradeHistory" | "exchange" | "signing" | "activity" | "reviewPresentations" | "admitReviewDiscard" | "uniswapV4Pools" | "ethereumPools" |
  "cardStore" | "snapshots" | "clock" | "prices"
>>;
type _InterfaceWalletOperations = Assert<Equal<
  InterfaceOwnerApplicationContext["walletOperations"],
  WalletManagementPort
>>;
type _WalletApplicationKeys = Assert<Equal<
  keyof WalletOwnerApplication<TestActiveWallet, TestWalletOperations>,
  "routes" | "close" | "shutdown" | "supportManifest" | "walletConnection" | "activeWallet" | "walletOperations" | "walletRequests"
>>;
type _WalletPortKeys = Assert<Equal<
  keyof WalletOwnerBootstrapPort,
  "configuration" | "privateStoreDirectory" | "projection" | "operations" |
  "sourceAuthority" | "capabilityAuthority" | "reviews"
>>;
type _WalletPortConfiguration = Assert<Equal<
  WalletOwnerBootstrapPort["configuration"],
  WalletConnectConfiguration
>>;
type _WalletConfigurationExposesNoProviderField = Assert<Equal<
  Extract<keyof WalletConnectConfiguration, string | number>,
  never
>>;
type _PrivateStoreDirectoryKeys = Assert<Equal<keyof WalletPrivateStoreDirectoryPort, "ensureDirectory">>;
type _ChainPortKeys = Assert<Equal<
  keyof ChainOwnerBootstrapPort,
  "configuration" | "sourceAuthority" | "capabilityAuthority" | "contractSourceVerification"
>>;
type _ChainPortConfiguration = Assert<Equal<
  ChainOwnerBootstrapPort["configuration"],
  RuntimeRpcConfiguration
>>;
type _RuntimeConfigurationKeys = Assert<Equal<keyof RuntimeConfiguration, "chain" | "rpc" | "ethereumRpc" | "wallet">>;
type _RuntimeChainConfigurationKeys = Assert<Equal<keyof RuntimeChainConfiguration, "chainId">>;
type _RuntimeRpcConfigurationKeys = Assert<Equal<keyof RuntimeRpcConfiguration, "chain" | "endpoint">>;
type _EthereumSwapTrace = Assert<Equal<NonNullable<RuntimeConfiguration["ethereumRpc"]>["swapTrace"], "flatCallTracer" | undefined>>;
type _OwnerOnlyStateFileLeaseSizeInput = Assert<Equal<
  NonNullable<Parameters<typeof acquireOwnerOnlyStateFileLease>[1]>,
  OwnerOnlyStateFileSize
>>;

declare const ownerOnlyStateFilePath: string;
const exerciseOwnerOnlyStateFileSizeType = (): void => {
  acquireOwnerOnlyStateFileLease(ownerOnlyStateFilePath, { exact: 0, maximum: 1 });
  // @ts-expect-error Misspelled size constraints must not be silently ignored.
  acquireOwnerOnlyStateFileLease(ownerOnlyStateFilePath, { maxium: 1 });
  // @ts-expect-error Known size constraints must retain their numeric type.
  acquireOwnerOnlyStateFileLease(ownerOnlyStateFilePath, { exact: "0" });
};
void exerciseOwnerOnlyStateFileSizeType;
type _WalletConnectionReadKeys = Assert<Equal<keyof WalletConnectionReadCapabilityPort, "connection">>;
type _ActiveWalletReadKeys = Assert<Equal<keyof ActiveWalletReadPort,
  "capture" | "resolveAccount" | "validateBoundAccount" | "assertBoundAccountCurrent">>;
type _WalletBoundAccountKeys = Assert<Equal<keyof WalletBoundAccountReference,
  "connectionId" | "account" | "requiredMethods" | "permissionRevision">>;
type _WalletAccountSelectionKeys = Assert<Equal<keyof WalletAccountSelectionPort, "getAccountSelection" | "selectAccount">>;
type _WalletConnectedObservationKeys = Assert<Equal<keyof Extract<WalletConnectionData, {status: "connected"}>,
  "status" | "connectionId" | "expiresAt" | "namespaces">>;
type _ChainReadKeys = Assert<Equal<
  keyof ChainReadCapabilityPort,
  "accountBalance" | "addressInspect" | "chainStatus" | "transactionInspect" | "additionalReads"
>>;
type _WalletHandoffKeys = Assert<Equal<
  keyof WalletOwnerHandoff<TestActiveWallet>,
  "supportManifest" | "walletConnection" | "activeWallet"
>>;
type _WalletHandoffActiveWallet = Assert<Equal<
  WalletOwnerHandoff<TestActiveWallet>["activeWallet"],
  TestActiveWallet
>>;
type _ChainHandoffKeys = Assert<Equal<
  keyof ChainOwnerHandoff,
  "supportManifest" | "addressTargets" | "invocations" | "chainReads" | "tokenInspection" | "tokenAdditionReads" |
  "officialAssetReads" | "accountAssetReads" | "currentBlockReads" | "protocolReads" | "transactions" | "additionalNetworks"
>>;
type _RuntimeHandleKeys = Assert<Equal<
  keyof LocalRuntime,
  "ownerState" | "presentationSnapshotStore" | "presentationPublicationKeys" | "start" | "dispatchRuntimeRequest" |
  "openOwnerSession" | "stop" | "startExclusive"
>>;
type _RuntimeOptionKeys = Assert<Equal<
  keyof LocalRuntimeOptions<TestActiveWallet, TestWalletOperations>,
  "location" | "environment" | "now" | "onShutdownRequested" | "robinhoodOfficialAssetSourceClient" |
    "contractSourceVerificationFactory" | "ethereumHistoryArchiveFactory" | "walletApplicationFactory" |
    "chainApplicationFactory" | "interfaceApplicationFactory"
>>;
type RequiredRuntimeInputs = {
  location: RuntimeLocationSource;
  environment: Readonly<Record<string, string | undefined>>;
};
// The required composition inputs are part of every prefix case, so each
// rejection below is attributed to the factory prefix rule alone.
type _BaseInputRequired = AssertFalse<{} extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _NoFactoryPrefix = Assert<RequiredRuntimeInputs extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _WalletFactoryPrefix = Assert<RequiredRuntimeInputs & {
  walletApplicationFactory: TestWalletApplicationFactory;
} extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _ChainFactoryPrefix = Assert<RequiredRuntimeInputs & {
  walletApplicationFactory: TestWalletApplicationFactory;
  chainApplicationFactory: TestChainApplicationFactory;
} extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _InterfaceFactoryPrefix = Assert<RequiredRuntimeInputs & {
  walletApplicationFactory: TestWalletApplicationFactory;
  chainApplicationFactory: TestChainApplicationFactory;
  interfaceApplicationFactory: TestInterfaceApplicationFactory;
} extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _ChainWithoutWalletRejected = AssertFalse<RequiredRuntimeInputs & {
  chainApplicationFactory: TestChainApplicationFactory;
} extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _InterfaceWithoutChainRejected = AssertFalse<RequiredRuntimeInputs & {
  walletApplicationFactory: TestWalletApplicationFactory;
  interfaceApplicationFactory: TestInterfaceApplicationFactory;
} extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _MismatchedActiveWalletRejected = AssertFalse<RequiredRuntimeInputs & {
  walletApplicationFactory: TestWalletApplicationFactory;
  chainApplicationFactory: ChainOwnerApplicationFactory<OtherActiveWallet>;
} extends LocalRuntimeOptions<TestActiveWallet, TestWalletOperations> ? true : false>;
type _WalletSessionSourceKeys = Assert<Equal<
  keyof WalletSessionSource,
  "sourceId" | "candidateId" | "topicDigest" | "observationAuthority"
>>;
type _TokenCatalogApplicationStoreKeys = Assert<Equal<
  keyof TokenCatalogApplicationDependencies["store"],
  "getSelection" | "getSelectionState" | "listSelections"
>>;
type _TokenCatalogHandoffKeys = Assert<Equal<
  keyof TokenCatalogOwnerHandoff,
  "supportManifest" | keyof typeof tokenCatalogConsumerPortContract
>>;
type _TokenCatalogQueryKeys = Assert<Equal<
  keyof TokenCatalogQueryApplicationPort,
  ConsumerPortKeys<typeof tokenCatalogConsumerPortContract.tokenCatalogQueries>
>>;
type _TokenCatalogManagementKeys = Assert<Equal<
  keyof TokenCatalogManagementApplicationPort,
  ConsumerPortKeys<typeof tokenCatalogConsumerPortContract.tokenCatalogManagement>
>>;

export type RuntimePortTypeContracts =
  | _WalletContextKeys
  | _ChainContextKeys
  | _ChainActiveWallet
  | _InterfaceContextKeys
  | _InterfaceWalletOperations
  | _WalletApplicationKeys
  | _WalletPortKeys
  | _WalletPortConfiguration
  | _PrivateStoreDirectoryKeys
  | _ChainPortKeys
  | _ChainPortConfiguration
  | _RuntimeConfigurationKeys
  | _RuntimeChainConfigurationKeys
  | _RuntimeRpcConfigurationKeys
  | _EthereumSwapTrace
  | _OwnerOnlyStateFileLeaseSizeInput
  | _WalletConnectionReadKeys
  | _ActiveWalletReadKeys
  | _WalletBoundAccountKeys
  | _WalletAccountSelectionKeys
  | _WalletConnectedObservationKeys
  | _ChainReadKeys
  | _WalletHandoffKeys
  | _WalletHandoffActiveWallet
  | _ChainHandoffKeys
  | _RuntimeHandleKeys
  | _RuntimeOptionKeys
  | _NoFactoryPrefix
  | _WalletFactoryPrefix
  | _ChainFactoryPrefix
  | _InterfaceFactoryPrefix
  | _ChainWithoutWalletRejected
  | _InterfaceWithoutChainRejected
  | _MismatchedActiveWalletRejected
  | _WalletSessionSourceKeys
  | _TokenCatalogApplicationStoreKeys
  | _TokenCatalogHandoffKeys
  | _TokenCatalogQueryKeys
  | _TokenCatalogManagementKeys;
