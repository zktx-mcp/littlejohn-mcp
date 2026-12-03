import {productChainId} from "../registry/index.js";
import type { RuntimeRouteRegistry } from "../runtime/http-routing.js";
import { createApplicationLifecycle } from "../runtime/application-lifecycle.js";
import type { OwnedResourceRegistry } from "../runtime/resource-ownership.js";
import type { RuntimeSupportManifest } from "../runtime/support-manifest.js";
import { createAccountAssetApplication } from "./application.js";
import {accountAssetApplicationContracts, type AccountAssetCollectionInput} from "./contracts.js";
import { AccountAssetOperationError } from "./errors.js";
import {accountAssetCollectionRequestBody} from "./http-contract.js";
import { extendAccountAssetControlRouteRegistry } from "./routes.js";
import type {
  AccountAssetApplicationPort,
  AccountAssetReadProcessDependencies,
} from "./ports.js";
import { extendAccountAssetSupportManifest } from "./support.js";

export interface AccountAssetApplication extends AccountAssetApplicationPort {
  readonly routes: RuntimeRouteRegistry;
  readonly supportManifest: RuntimeSupportManifest;
  close(): Promise<void>;
}

export interface AccountAssetApplicationFactoryInput extends AccountAssetReadProcessDependencies {
  readonly additionalNetworks?: ReadonlyMap<string, Pick<AccountAssetReadProcessDependencies, "addressTargets" | "currentBlockReads" | "officialAssetReads"> &
    {readonly accountAssetReads: AccountAssetReadProcessDependencies["chainReads"]}>;
  readonly routes: RuntimeRouteRegistry;
  readonly supportManifest: RuntimeSupportManifest;
  readonly startupResources: OwnedResourceRegistry;
}

export const createAccountAssetApplicationFactory = async (
  input: AccountAssetApplicationFactoryInput,
): Promise<AccountAssetApplication> => {
  const lifecycle = createApplicationLifecycle();
  const lifecycleOwnership = input.startupResources.register(lifecycle);
  const assertOpen = (): void => {
    if (!lifecycle.admission.isOpen) throw new AccountAssetOperationError("runtime_state_unavailable");
  };
  try {
    const application = createAccountAssetApplication(input);
    lifecycle.resources.register(application);
    const networks = new Map([[productChainId as string, application]]);
    for (const [chainId, ports] of input.additionalNetworks ?? []) {
      const network = createAccountAssetApplication({...input, addressTargets: ports.addressTargets,
        currentBlockReads: ports.currentBlockReads, officialAssetReads: ports.officialAssetReads, chainReads: ports.accountAssetReads});
      lifecycle.resources.register(network);
      networks.set(chainId, network);
    }
    const accountAssets = Object.freeze({
      list(request: AccountAssetCollectionInput, signal?: AbortSignal) {
        assertOpen();
        let command;
        try { command = accountAssetApplicationContracts.collection.parseInput(request); }
        catch { return Promise.resolve(new AccountAssetOperationError("invalid_input").failure); }
        const network = networks.get(command.chainId ?? productChainId);
        if (!network) return Promise.resolve(new AccountAssetOperationError("invalid_input").failure);
        return network.list(accountAssetCollectionRequestBody(command), signal);
      },
    }) satisfies AccountAssetApplicationPort;
    const supportManifest = extendAccountAssetSupportManifest(input.supportManifest);
    const routes = extendAccountAssetControlRouteRegistry({
      routes: input.routes,
      accountAssets,
    });
    const result = Object.freeze({
      routes,
      supportManifest,
      ...accountAssets,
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
        "Account assets startup and cleanup failed.",
      );
    }
    throw startupError;
  }
};
