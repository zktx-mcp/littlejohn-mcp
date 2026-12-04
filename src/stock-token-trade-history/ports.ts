import type {StockTokenTradeHistorySourceResolutionLabel} from "./source-semantics.js";
import type {EthereumHistorySource, ethereumHistoryMarket} from "./result.js";
import type {
  UtcTimestamp,
  CapabilityBinding,
  CapabilityInvocationAuthority,
  InvocationBoundaryPorts,
  ObservationAuthority,
} from "../core/index.js";
import type {CanonicalBlock, ChainInvocationPort, CurrentBlockReadPort, OfficialAssetChainReadPort, PinnedEvmReadPort} from "../chain/index.js";
import type { OfficialAssetReadPort } from "../registry/index.js";
import type { ApplicationAdmission } from "../runtime/application-lifecycle.js";
import type { StockTokenTradeHistorySourcePort } from "./source-contract.js";
import type { stockTokenTradeHistoryCapability } from "./contracts.js";

/** A reader is registered for one exact market. No Ethereum transport is installed by default. */
export interface MarketHistoryArchive {
  readonly market: typeof ethereumHistoryMarket;
  readonly observationAuthority: ObservationAuthority;
  read(request: Readonly<{
    block: CanonicalBlock;
    requestedStart: UtcTimestamp;
    requestedEnd: UtcTimestamp;
    resolution: StockTokenTradeHistorySourceResolutionLabel;
  }>, signal: AbortSignal): Promise<EthereumHistorySource>;
}

export interface EthereumHistoryScope {
  readonly invocationAuthority: CapabilityInvocationAuthority;
  readonly invocationPorts: InvocationBoundaryPorts;
  readonly archives?: readonly MarketHistoryArchive[];
  readonly reads?: Readonly<{
    nativeUnitAuthority: ObservationAuthority;
    currentBlockReads: CurrentBlockReadPort;
    protocolReads: PinnedEvmReadPort;
  }>;
}
export interface StockTokenTradeHistoryReadCapabilityPort {
  readonly ethereum?: CapabilityBinding<typeof stockTokenTradeHistoryCapability>;
  readonly binding: CapabilityBinding<typeof stockTokenTradeHistoryCapability>;
}

export interface StockTokenTradeHistoryApplicationPort
  extends StockTokenTradeHistoryReadCapabilityPort {
  close(): Promise<void>;
}

export interface StockTokenTradeHistoryApplicationDependencies {
  readonly ethereumNetwork?: EthereumHistoryScope;
  readonly admission: ApplicationAdmission;
  readonly chainInvocations: ChainInvocationPort;
  readonly currentBlockReads: CurrentBlockReadPort;
  readonly officialAssets: OfficialAssetReadPort;
  readonly officialAssetReads: OfficialAssetChainReadPort;
  readonly protocolReads: PinnedEvmReadPort;
  readonly source: StockTokenTradeHistorySourcePort;
  readonly invocationAuthority: CapabilityInvocationAuthority;
  readonly invocationPorts: InvocationBoundaryPorts;
  readonly officialAssetObservationAuthority: ObservationAuthority;
  readonly archiveObservationAuthority: ObservationAuthority;
}
