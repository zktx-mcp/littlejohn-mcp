import type { CanonicalClock } from "../core/index.js";
import type { OfficialAssetReadPort } from "../registry/index.js";
import type { RuntimeRouteRegistry } from "../runtime/http-routing.js";
import { createApplicationLifecycle } from "../runtime/application-lifecycle.js";
import type { OwnedResourceRegistry } from "../runtime/resource-ownership.js";
import type { RuntimeSupportManifest } from "../runtime/support-manifest.js";
import { createTokenCatalogApplication } from "./application.js";
import { TokenCatalogCoordinator } from "./coordinator.js";
import { TokenCatalogOperationError } from "./operation-error.js";
import type {
  AccountTokenSelectionStore,
  TokenCatalogApplicationPort,
  TokenCatalogConsumerPorts,
  TokenCatalogCoordinatorDependencies,
  TokenCatalogManagementApplicationPort,
  TokenCatalogQueryApplicationPort,
  TokenCatalogQueryStore,
  TokenCatalogStore,
} from "./ports.js";
import { extendTokenCatalogSupportManifest } from "./support.js";

const createTokenCatalogConsumerPorts = (
  application: TokenCatalogApplicationPort,
  accountTokenSelectionStore: AccountTokenSelectionStore,
  assertOpen: () => void,
  runQuery: <Result>(caller: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<Result>) => Promise<Result>,
): TokenCatalogConsumerPorts => {
  const tokenCatalogQueries = Object.freeze({
    async getSelection(input: Parameters<TokenCatalogApplicationPort["getSelection"]>[0], signal?: AbortSignal) {
      assertOpen();
      const result = await runQuery(signal, (ownedSignal) => application.getSelection(input, ownedSignal));
      assertOpen();
      return result;
    },
    async listSelections(input: Parameters<TokenCatalogApplicationPort["listSelections"]>[0], signal?: AbortSignal) {
      assertOpen();
      const result = await runQuery(signal, (ownedSignal) => application.listSelections(input, ownedSignal));
      assertOpen();
      return result;
    },
  }) satisfies TokenCatalogQueryApplicationPort;
  const tokenCatalogManagement = Object.freeze({
    prepareReview(input: Parameters<TokenCatalogApplicationPort["prepareReview"]>[0]) { assertOpen(); return application.prepareReview(input); },
    getReviewSource(operationId: string) { assertOpen(); return application.getReviewSource(operationId); },
    discardPreparedReview(prepared: Parameters<TokenCatalogApplicationPort["discardPreparedReview"]>[0]) { assertOpen(); return application.discardPreparedReview(prepared); },
    review(input: Parameters<TokenCatalogApplicationPort["review"]>[0]) {
      assertOpen();
      return application.review(input);
    },
    decide(input: Parameters<TokenCatalogApplicationPort["decide"]>[0], cardAdmission?: Parameters<TokenCatalogApplicationPort["decide"]>[1]) {
      assertOpen();
      return application.decide(input, cardAdmission);
    },
    readStoredOperation(operationId: string) {
      assertOpen();
      return application.readStoredOperation(operationId);
    },
    getOperation(input: Parameters<TokenCatalogApplicationPort["getOperation"]>[0]) {
      assertOpen();
      return application.getOperation(input);
    },
  }) satisfies TokenCatalogManagementApplicationPort;
  return Object.freeze({
    accountTokenSelectionStore: Object.freeze({
      isAccountRetained(input: Parameters<AccountTokenSelectionStore["isAccountRetained"]>[0]) {
        assertOpen();
        return accountTokenSelectionStore.isAccountRetained(input);
      },
      getState(input: Parameters<AccountTokenSelectionStore["getState"]>[0]) {
        assertOpen();
        return accountTokenSelectionStore.getState(input);
      },
      getForAccount(input: Parameters<AccountTokenSelectionStore["getForAccount"]>[0]) {
        assertOpen();
        return accountTokenSelectionStore.getForAccount(input);
      },
      listIncludedForAccount(input: Parameters<AccountTokenSelectionStore["listIncludedForAccount"]>[0]) {
        assertOpen();
        return accountTokenSelectionStore.listIncludedForAccount(input);
      },
      initializeDefaults(input: Parameters<AccountTokenSelectionStore["initializeDefaults"]>[0]) {
        assertOpen();
        return accountTokenSelectionStore.initializeDefaults(input);
      },
    }),
    tokenCatalogQueries,
    tokenCatalogManagement,
  });
};

export interface TokenCatalogApplication extends TokenCatalogConsumerPorts {
  readonly routes: RuntimeRouteRegistry;
  readonly supportManifest: RuntimeSupportManifest;
  close(): Promise<void>;
}

export interface TokenCatalogApplicationFactoryInput {
  readonly additionalNetworks?: TokenCatalogCoordinatorDependencies["additionalNetworks"];
  readonly routes: RuntimeRouteRegistry;
  readonly supportManifest: RuntimeSupportManifest;
  readonly addressTargets: TokenCatalogCoordinatorDependencies["addressTargets"];
  readonly additionChainReads: TokenCatalogCoordinatorDependencies["additionChainReads"];
  readonly officialAssets: OfficialAssetReadPort;
  readonly startupResources: OwnedResourceRegistry;
  readonly store: TokenCatalogStore;
  readonly readStore: TokenCatalogQueryStore;
  readonly accountTokenSelectionStore: AccountTokenSelectionStore;
  readonly clock: CanonicalClock;
  readonly signal: AbortSignal;
}

export const createTokenCatalogApplicationFactory = async (
  input: TokenCatalogApplicationFactoryInput,
): Promise<TokenCatalogApplication> => {
  const lifecycle = createApplicationLifecycle();
  const lifecycleOwnership = input.startupResources.register(lifecycle);
  const assertOpen = (): void => {
    if (!lifecycle.admission.isOpen) {
      throw new TokenCatalogOperationError("runtime_state_unavailable");
    }
  };
  try {
    const coordinator = new TokenCatalogCoordinator({
      addressTargets: input.addressTargets,
      ...(input.additionalNetworks && {additionalNetworks: input.additionalNetworks}),
      additionChainReads: input.additionChainReads,
      officialAssets: input.officialAssets,
      store: input.store,
      clock: input.clock,
      signal: input.signal,
    });
    lifecycle.resources.register(coordinator);
    const application = createTokenCatalogApplication({
      dependencies: {
        addressTargets: input.addressTargets,
      ...(input.additionalNetworks && {additionalNetworks: input.additionalNetworks}),
        store: input.readStore,
      },
      operations: coordinator,
    });
    const queryAbort = new AbortController();
    const querySignal = AbortSignal.any([input.signal, queryAbort.signal]);
    const queries = new Set<Promise<unknown>>();
    lifecycle.resources.register({ async close(): Promise<void> {
      queryAbort.abort();
      await Promise.allSettled([...queries]);
    } });
    const runQuery = <Result>(caller: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<Result>): Promise<Result> => {
      assertOpen();
      const signal = caller === undefined ? querySignal : AbortSignal.any([caller, querySignal]);
      const result = Promise.resolve().then(() => operation(signal)).finally(() => queries.delete(result));
      queries.add(result);
      return result;
    };
    const ports = createTokenCatalogConsumerPorts(
      application,
      input.accountTokenSelectionStore,
      assertOpen,
      runQuery,
    );
    const result = Object.freeze({
      routes: input.routes,
      supportManifest: extendTokenCatalogSupportManifest(input.supportManifest),
      ...ports,
      close: lifecycle.close,
    });
    lifecycle.open();
    lifecycleOwnership.transfer();
    return result;
  } catch (startupError) {
    try {
      await lifecycle.close();
      lifecycleOwnership.transfer();
    }
    catch (cleanupError) {
      throw new AggregateError(
        [startupError, cleanupError],
        "Token catalog startup and cleanup failed.",
      );
    }
    throw startupError;
  }
};
