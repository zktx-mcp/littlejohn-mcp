import type {CapabilityBinding, CapabilityInvocationAuthority, InvocationBoundaryPorts, ObservationAuthority, ObservationAuthorityRegistration} from "../core/index.js";
import type {EvmAddress} from "../evm/identities.js";
import type {
  ChainInvocationPort, CurrentBlockReadPort, OfficialAssetChainReadPort, PinnedEvmReadPort,
} from "../chain/index.js";
import type { OfficialAssetReadPort } from "../registry/index.js";
import type { ApplicationAdmission } from "../runtime/application-lifecycle.js";
import type { poolPricesCapability, marketAssetsCapability } from "./contracts.js";
import type { PoolCandidateSourceResult } from "./source-contract.js";
import type { PoolPriceReadPort } from "../protocols/pool-price-port.js";

export interface PoolCandidateSourcePort {
  readonly observationAuthorityRegistration: ObservationAuthorityRegistration;
  read(stockTokenAddress: EvmAddress, signal: AbortSignal): Promise<PoolCandidateSourceObservation>;
  close(): Promise<void>;
}
export interface PoolCandidateSourceObservation {
  readonly result: PoolCandidateSourceResult;
  readonly observationAuthority: ObservationAuthority;
}

export interface MarketNetwork {
  readonly invocationAuthority: CapabilityInvocationAuthority;
  readonly invocationPorts: InvocationBoundaryPorts;
  readonly reads?: Readonly<{currentBlockReads: CurrentBlockReadPort; protocolReads: PinnedEvmReadPort; poolReads: PoolPriceReadPort}>;
}
export interface MarketBindings {
  readonly prices: CapabilityBinding<typeof poolPricesCapability>;
  readonly tokens: CapabilityBinding<typeof marketAssetsCapability>;
}
export interface MarketPriceReadPort extends MarketBindings {
  readonly ethereum?: MarketBindings;
}
export interface MarketPriceApplicationPort extends MarketPriceReadPort { close(): Promise<void>; }
export interface MarketPriceDependencies {
  readonly ethereumNetwork?: MarketNetwork;
  readonly admission: ApplicationAdmission;
  readonly ownerSignal: AbortSignal;
  readonly chainInvocations: ChainInvocationPort;
  readonly currentBlockReads: CurrentBlockReadPort;
  readonly officialAssetReads: OfficialAssetChainReadPort;
  readonly protocolReads: PinnedEvmReadPort;
  readonly officialAssets: OfficialAssetReadPort;
  readonly poolReads: PoolPriceReadPort;
  readonly source: PoolCandidateSourcePort;
  readonly officialAssetObservationAuthority: ObservationAuthority;
  readonly invocationAuthority: CapabilityInvocationAuthority;
  readonly invocationPorts: InvocationBoundaryPorts;
}
