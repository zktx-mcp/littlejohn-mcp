import type {
  WalletConnectionReadCapabilityPort,
  WalletOwnerApplicationContext,
} from "../runtime/application-context.js";
import type { HttpOwnerApplication } from "../runtime/http-owner.js";
import {
  requireProcessTermination,
  type RuntimeShutdownOutcome,
} from "../runtime/shutdown.js";
import { extendWalletRuntimeSupportManifest, type RuntimeSupportManifest } from "../runtime/support-manifest.js";
import {compareCodePointSequences, getCapabilityDefinitionSnapshot} from "../core/index.js";
import {walletConnectionCapability} from "./connection-capability.js";
import {
  type WalletManagementPort,
} from "./contracts.js";
import { walletManagementCapabilityIdList } from "./management-contracts.js";
import {walletAccountSelectionContracts} from "./account-selection-contract.js";
import {
  createWalletCoordinator,
  type ActiveWalletReadPort,
  type WalletCoordinatorPort,
} from "./coordinator.js";
import { isWalletConnectClientError, type WalletConnectClientPort } from "./client-contract.js";
import { WalletSdkWorkerClient } from "./worker-client.js";
import { runtimeReleased } from "../runtime/shutdown.js";
import type { WalletRequestPort, WalletRequestInput, WalletRequestAttempt, WalletTransactionAttempt } from "./request-contract.js";

const walletInternalAvailability = Object.freeze({
  overall: "internal" as const,
  direct: "internal" as const,
  http: "internal" as const,
  mcp: "unavailable" as const,
  cli: "unavailable" as const,
});

export const extendWalletSupportManifest = (
  parent: RuntimeSupportManifest,
): RuntimeSupportManifest => extendWalletRuntimeSupportManifest(parent, {
  registrations: [...walletManagementCapabilityIdList, ...Object.values(walletAccountSelectionContracts).map((entry) => entry.capabilityId)]
    .sort(compareCodePointSequences)
    .map((capabilityId) => ({
      capabilityId,
      availability: walletInternalAvailability,
    })),
  changes: [{
    capabilityId: getCapabilityDefinitionSnapshot(walletConnectionCapability).capabilityId,
    availability: walletInternalAvailability,
  }],
});

type WalletConnectClientFactory = (
  wallet: WalletOwnerApplicationContext["wallet"],
  signal: AbortSignal,
) => WalletConnectClientPort | Promise<WalletConnectClientPort>;

export interface WalletOwnerApplication<
  ActiveWallet extends object,
  WalletOperations extends object,
> extends HttpOwnerApplication {
  readonly supportManifest: RuntimeSupportManifest;
  readonly walletConnection: WalletConnectionReadCapabilityPort;
  readonly activeWallet: ActiveWallet;
  readonly walletOperations: WalletOperations;
  readonly walletRequests: WalletRequestPort;
  shutdown(): Promise<RuntimeShutdownOutcome>;
}

export type WalletOwnerApplicationFactory<
  ActiveWallet extends object,
  WalletOperations extends object,
> = (
  context: WalletOwnerApplicationContext,
) => Promise<WalletOwnerApplication<ActiveWallet, WalletOperations>> |
  WalletOwnerApplication<ActiveWallet, WalletOperations>;

export const createWalletOwnerApplicationFactory = (
  createClient: WalletConnectClientFactory,
): WalletOwnerApplicationFactory<
  ActiveWalletReadPort,
  WalletManagementPort
> => {
  if (typeof createClient !== "function") {
    throw new TypeError("Wallet client factory must be a function.");
  }

  const createApplication = async (
    context: WalletOwnerApplicationContext,
  ): Promise<WalletOwnerApplication<
    ActiveWalletReadPort,
    WalletManagementPort
  >> => {
    const localShutdown = new AbortController();
    const lifecycleSignal = AbortSignal.any([context.signal, localShutdown.signal]);
    const client = await createClient(context.wallet, lifecycleSignal);
    const resource = Object.freeze({ close: () => client.contain() });
    try {
      const startupRegistration = context.startupResources.register(resource);
      const createdCoordinator: WalletCoordinatorPort = await createWalletCoordinator({ client, wallet: context.wallet, lifecycleSignal });
      let shutdownWork: Promise<RuntimeShutdownOutcome> | undefined;
      const shutdown = (): Promise<RuntimeShutdownOutcome> => {
        if (shutdownWork !== undefined) return shutdownWork;
        let resolveShutdown!: (outcome: RuntimeShutdownOutcome) => void;
        let rejectShutdown!: (error: unknown) => void;
        shutdownWork = new Promise<RuntimeShutdownOutcome>((resolve, reject) => {
          resolveShutdown = resolve;
          rejectShutdown = reject;
        });
        try {
          localShutdown.abort();
          const containment = client.contain();
          void Promise.all([containment, createdCoordinator.close()]).then(() => resolveShutdown(runtimeReleased), rejectShutdown);
        } catch (error) {rejectShutdown(error);}
        return shutdownWork;
      };
      function startRequest(input: Extract<WalletRequestInput, {kind: "transaction"}>): Promise<WalletTransactionAttempt>;
      function startRequest(input: WalletRequestInput): Promise<WalletRequestAttempt>;
      async function startRequest(input: WalletRequestInput): Promise<WalletRequestAttempt> {
        if (input.kind !== "transaction") return client.startRequest(input);
        try { return await client.startRequest(input); }
        catch (error) {
          if (!isWalletConnectClientError(error) || error.code !== "local_admission") throw error;
          const refused = Promise.resolve({status: "not_sent" as const});
          return Object.freeze({response: refused, settlement: refused, firstHash: Promise.resolve(null),
            originalOutcomes: () => ({response: null, settlement: null})} satisfies WalletTransactionAttempt);
        }
      }
      const application = Object.freeze({
        routes: context.routes,
        supportManifest: extendWalletSupportManifest(context.supportManifest),
        walletConnection: createdCoordinator.walletConnection,
        activeWallet: createdCoordinator.activeWallet,
        walletOperations: createdCoordinator as WalletManagementPort,
        walletRequests: Object.freeze({
          hasPendingRequest: () => client.hasPendingRequest(),
          startRequest,
        }),
        shutdown,
        close: async (): Promise<void> => { await shutdown(); },
      });
      startupRegistration.replace(resource, application);
      startupRegistration.transfer();
      return application;
    } catch (error) {
      localShutdown.abort();
      try { await client.contain(); }
      catch { throw requireProcessTermination(error); }
      throw error;
    }

  };

  return Object.freeze(createApplication);
};

export const createWalletOwnerApplication = createWalletOwnerApplicationFactory(
  (wallet, signal) => new WalletSdkWorkerClient(wallet, signal),
);
