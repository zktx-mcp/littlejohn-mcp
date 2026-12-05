import {
  bindCapability,
  type HandlerInvocationContext,
  type InvocationBoundaryPorts,
  type ObservationWriter,
} from "../core/index.js";
import {ethereumMainnetId, ethereumUsdc, ethereumUsdcDecimals, productChainId} from "../registry/client.js";
import {HistorySourceDataError} from "./source-semantics.js";
import { normalizePinnedEvmReadFailure } from "../chain/index.js";
import type { StockFactoryVerificationResult } from "../registry/index.js";
import { CapabilityReadExecutionOwner } from "../runtime/read-execution.js";
import {
  projectStockTokenTradeHistoryEvidenceStages, historyQuoteUnitClaim, historyNativeUnitClaim, historyArchiveClaim,
} from "./capability-evidence.js";
import {
  stockTokenTradeHistoryCapability,
  stockTokenTradeHistoryErrorRegistry,
  stockTokenTradeHistoryEvidence,
  stockTokenTradeHistoryFailureCodes,
} from "./contracts.js";
import type { StockTokenTradeHistoryInput } from "./period-contract.js";
import type {
  StockTokenTradeHistoryApplicationDependencies,
  StockTokenTradeHistoryApplicationPort, MarketHistoryArchive,
} from "./ports.js";
import {
  createStockTokenTradeHistoryArchiveResult, createEthereumHistoryResult,
  createStockTokenTradeHistoryDecimalsUnavailable,
  createStockTokenTradeHistoryStockFactoryUnavailable,
  resolveStockTokenTradeHistoryOfficialAsset,
} from "./result-builder.js";
import {
  stockTokenTradeHistoryRequestAtBlock, ethereumHistoryMarket, selectedHistoryMarketSchema, assertStockTokenTradeHistoryIntrinsicData,
  type EthereumHistoryRead, type LocalHistorySelection, type RobinhoodHistoryData,
  type StockTokenTradeHistoryData,
} from "./result.js";
import {
  EthereumHistoryReadError,
  isStockTokenTradeHistorySourceRateLimitError,
} from "./source-contract.js";

type StockTokenTradeHistoryFailureCode = (typeof stockTokenTradeHistoryFailureCodes)[number];

const failure = (code: StockTokenTradeHistoryFailureCode) => Object.freeze({
  status: "failure" as const,
  code,
  issues: Object.freeze([]),
});


const recordEvidence = (
  data: RobinhoodHistoryData,
  observations: ObservationWriter,
  dependencies: StockTokenTradeHistoryApplicationDependencies,
): void => {
  const stages = projectStockTokenTradeHistoryEvidenceStages(data);
  const official = observations.bind(stockTokenTradeHistoryEvidence.targets.official);
  observations.record(official.slot, {
    source: dependencies.officialAssetObservationAuthority,
    claims: [{
      role: official.roles.value,
      value: stages.official.claim!,
    }],
  });
  if (!stages.stockFactory.reached || stages.stockFactory.claim === undefined) return;
  const stockFactory = observations.bind(stockTokenTradeHistoryEvidence.targets.stockFactory);
  observations.record(stockFactory.slot, {
    source: dependencies.protocolReads.observationAuthority,
    claims: [{
      role: stockFactory.roles.value,
      value: stages.stockFactory.claim,
      chainAnchor: stages.stockFactory.chainAnchor!,
    }],
  });
  if (!stages.decimals.reached || stages.decimals.claim === undefined) return;
  const decimals = observations.bind(stockTokenTradeHistoryEvidence.targets.decimals);
  observations.record(decimals.slot, {
    source: dependencies.protocolReads.observationAuthority,
    claims: [{
      role: decimals.roles.value,
      value: stages.decimals.claim,
      chainAnchor: stages.decimals.chainAnchor!,
    }],
  });
  if (!stages.archive.reached || stages.archive.claim === undefined) return;
  const archive = observations.bind(stockTokenTradeHistoryEvidence.targets.archive);
  observations.record(archive.slot, {
    source: dependencies.archiveObservationAuthority,
    claims: [{
      role: archive.roles.value,
      value: stages.archive.claim,
    }],
  });
};

const executeRead = async (
  request: StockTokenTradeHistoryInput,
  context: HandlerInvocationContext<InvocationBoundaryPorts>,
  observations: ObservationWriter,
  dependencies: StockTokenTradeHistoryApplicationDependencies,
  ethereumArchives: ReadonlyMap<string, MarketHistoryArchive>,
) => {
  try {
    const chainId = request.chainId ?? productChainId;
    if (context.chainScope !== chainId) return failure("invalid_input");
    const symbol = "symbol" in request ? request.symbol : "tokenAddress" in request ? request.tokenAddress : "ETH";
    const native = "native" in request || ("symbol" in request && request.symbol === "ETH");
    if (chainId === ethereumMainnetId || native) {
      if (chainId !== ethereumMainnetId || !native) {
        const data: LocalHistorySelection = {chainId, symbol, period: request.period, status: "unavailable", reason: "no_registered_market"};
        return {status: "success" as const, data};
      }
      const scope = dependencies.ethereumNetwork;
      const reader = ethereumArchives.get(ethereumHistoryMarket.poolId);
      if (!reader) {
        return {status: "success" as const, data: {chainId, symbol: "ETH", period: request.period,
          status: "unavailable", reason: "history_source_not_configured", market: ethereumHistoryMarket} as const};
      }
      if (!scope?.reads) return failure("chain_response_unavailable");
      const reads = scope.reads;
      const data = await dependencies.chainInvocations.run(context.signal, async chainContext => {
        const block = await reads.currentBlockReads.resolveCurrentBlock(chainContext);
        const unit = await reads.protocolReads.readTokenDecimals(chainContext, block, ethereumUsdc.address);
        if (unit.status !== "observed") return failure("source_unavailable");
        if (BigInt(unit.value) !== BigInt(ethereumUsdcDecimals)) return failure("source_inconsistent");
        const bounds = stockTokenTradeHistoryRequestAtBlock(request, block.anchor);
        let publication: Awaited<ReturnType<MarketHistoryArchive["read"]>>;
        try {
          publication = await reader.read({block, requestedStart: bounds.requestedStart,
            requestedEnd: bounds.requestedEnd, resolution: bounds.resolution.label}, chainContext.signal);
        } catch (error) {
          if (error instanceof EthereumHistoryReadError) return failure(error.code);
          throw error;
        }
        const observedAt = context.clock.now();
        let result: EthereumHistoryRead;
        try {
          result = createEthereumHistoryResult(request, block.anchor, ethereumUsdcDecimals, publication, observedAt);
        } catch (error) {
          if (error instanceof HistorySourceDataError) return failure("source_inconsistent");
          throw error;
        }
        assertStockTokenTradeHistoryIntrinsicData(result);
        return result;
      });
      if (data.status === "failure") return data;
      const nativeSlot = observations.bind(stockTokenTradeHistoryEvidence.nativeTarget);
      observations.record(nativeSlot.slot, {source: reads.nativeUnitAuthority,
        claims: [{role: nativeSlot.roles.value, value: historyNativeUnitClaim(data)}]});
      const units = observations.bind(stockTokenTradeHistoryEvidence.unitTarget);
      observations.record(units.slot, {source: reads.protocolReads.observationAuthority,
        claims: [{role: units.roles.value, value: historyQuoteUnitClaim(data), chainAnchor: data.block}]});
      const archive = observations.bind(stockTokenTradeHistoryEvidence.archiveTarget);
      observations.record(archive.slot, {source: reader.observationAuthority,
        claims: [{role: archive.roles.value, value: historyArchiveClaim(data)}]});
      return {status: "success" as const, data};
    }
    const official = await dependencies.officialAssets.synchronize(context.signal);
    if (official.status === "unavailable") return failure(official.reason);
    const selected = resolveStockTokenTradeHistoryOfficialAsset(request, official.snapshot);
    let data: StockTokenTradeHistoryData;
    if (selected.status === "unavailable") {
      data = selected.data;
    } else {
      data = await dependencies.chainInvocations.run(context.signal, async (chainContext) => {
        const block = await dependencies.currentBlockReads.resolveCurrentBlock(chainContext);
        const stockFactory: StockFactoryVerificationResult =
          await dependencies.officialAssetReads.verifyAtBlock(
            selected.officialAsset.member,
            block,
            chainContext,
          );
        if (stockFactory.status === "unavailable") {
          return createStockTokenTradeHistoryStockFactoryUnavailable({
            request,
            officialAsset: selected.officialAsset,
            block: block.anchor,
            stockFactory,
          });
        }
        const decimals = await dependencies.protocolReads.readTokenDecimals(
          chainContext,
          block,
          selected.officialAsset.member.contractAddress,
        );
        if (decimals.status === "reverted") {
          return createStockTokenTradeHistoryDecimalsUnavailable({
            request,
            officialAsset: selected.officialAsset,
            block: block.anchor,
            stockFactory: stockFactory.verification,
          });
        }
        const tokenDecimals = Number(decimals.value);
        const requestAtBlock = stockTokenTradeHistoryRequestAtBlock(request, block.anchor);
        const source = await dependencies.source.read({
          baseCurrencyAddress: selected.officialAsset.member.contractAddress,
          baseCurrencyDecimals: tokenDecimals,
          requestedStart: requestAtBlock.requestedStart,
          requestedEnd: requestAtBlock.requestedEnd,
          canonicalBlock: block.anchor,
          resolution: requestAtBlock.resolution.label,
        }, chainContext.signal);
        return createStockTokenTradeHistoryArchiveResult({
          request,
          officialAsset: selected.officialAsset,
          block: block.anchor,
          stockFactory: stockFactory.verification,
          tokenDecimals,
          source,
        });
      });
    }
    if ("chainId" in data) throw new TypeError("Unexpected market scope.");
    recordEvidence(data, observations, dependencies);
    return Object.freeze({ status: "success" as const, data });
  } catch (error) {
    if (isStockTokenTradeHistorySourceRateLimitError(error)) return failure("rate_limited");
    const code = normalizePinnedEvmReadFailure(error, context.signal);
    if (code === "not_found") throw error;
    if (code !== undefined) return failure(code);
    throw error;
  }
};

export const createStockTokenTradeHistoryApplication = (
  dependencies: StockTokenTradeHistoryApplicationDependencies,
): StockTokenTradeHistoryApplicationPort => {
  const ethereumArchives = new Map<string, MarketHistoryArchive>();
  for (const reader of dependencies.ethereumNetwork?.archives ?? []) {
    const {poolId} = selectedHistoryMarketSchema.parse(reader.market);
    if (ethereumArchives.has(poolId)) throw new TypeError("Duplicate archive for the same history market.");
    ethereumArchives.set(poolId, reader);
  }
  const owner = new CapabilityReadExecutionOwner(dependencies.admission, stockTokenTradeHistoryErrorRegistry);
  const bindNetwork = (scope: Pick<StockTokenTradeHistoryApplicationDependencies, "invocationAuthority" | "invocationPorts">) => bindCapability({
    definition: stockTokenTradeHistoryCapability,
    errorRegistry: stockTokenTradeHistoryErrorRegistry,
    invocationAuthority: scope.invocationAuthority,
    executionOwner: owner,
    createInvocationPorts: () => scope.invocationPorts,
    handler: (request, context, observations) =>
      executeRead(request, context, observations, dependencies, ethereumArchives),
  });
  return Object.freeze({binding: bindNetwork(dependencies), ...(dependencies.ethereumNetwork && {ethereum: bindNetwork(dependencies.ethereumNetwork)}), close: () => owner.close() });
};
