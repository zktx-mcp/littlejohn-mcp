import {productChainId} from "../registry/client.js";
import type {EvmChainId} from "../evm/identities.js";
import {TokenCatalogOperationError} from "./operation-error.js";
import type {TokenCatalogCoordinatorDependencies} from "./ports.js";

type NetworkPorts = Pick<TokenCatalogCoordinatorDependencies, "addressTargets" | "additionChainReads">;

export const tokenNetworkFor = <T extends Pick<NetworkPorts, "addressTargets">>(
  primary: T, additional: ReadonlyMap<string, NetworkPorts> | undefined, chainId: EvmChainId,
): T | NetworkPorts => {
  if (chainId === productChainId) return primary;
  const network = additional?.get(chainId);
  if (!network) throw new TokenCatalogOperationError("invalid_input");
  return network;
};
