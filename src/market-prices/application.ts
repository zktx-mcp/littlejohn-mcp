import {assertObservationAuthorityRegistrationOwns, bindCapability, captureCanonicalJson, type HandlerInvocationContext, type InvocationBoundaryPorts, type ObservationWriter} from "../core/index.js";
import {ethereumMainnetId, ethereumMarketAssets, ethereumUsdc, ethereumUsdcDecimals, nativeAssetUnitFor, productChainId, productUsdgAsset} from "../registry/client.js";
import { normalizePinnedEvmReadFailure, type CanonicalBlock, type ChainInvocationContext } from "../chain/index.js";
import { isActiveOfficialAsset, projectOfficialAssetSnapshotEvidence } from "../registry/index.js";
import { CapabilityReadExecutionOwner } from "../runtime/read-execution.js";
import { PoolPriceReadError, poolPriceFailureStatus } from "../protocols/pool-price-contract.js";
import {
  poolPricesCapability, marketAssetsCapability, poolPricesErrorRegistry,
  poolPricesEvidence, marketAssetsEvidence, poolPricesFailureCodes,
} from "./contracts.js";
import { selectedPoolObservation, marketPriceEvidenceStages } from "./capability-evidence.js";
import { admitPoolCandidateSourceResult, PoolCandidateSourceError } from "./source-contract.js";
import {
  ethereumCatalog, ethereumPriceCandidate, isNativeMarketRequest, priceFromPoolState, type PricedPool,
  type EthereumPriceData, type RobinhoodPriceData, type PoolPricesInput,
} from "./result.js";
import type {AssetIdentity, Erc20AssetIdentity} from "../evm/amounts.js";
import type {PoolPriceReadPort} from "../protocols/pool-price-port.js";
import type { MarketPriceApplicationPort, MarketPriceDependencies } from "./ports.js";

const failure = (code: typeof poolPricesFailureCodes[number]) => ({ status: "failure" as const, code, issues: [] });
const mapFailure = (error: unknown, signal: AbortSignal) => {
  signal.throwIfAborted();
  if (error instanceof PoolCandidateSourceError) return failure(error.code);
  const code = normalizePinnedEvmReadFailure(error, signal);
  if (code !== undefined && code !== "not_found") return failure(code);
  throw error;
};

const classifyPoolFailure = (error: unknown, context: ChainInvocationContext, candidate: PricedPool["candidate"]): PricedPool => {
  context.signal.throwIfAborted();
  let reason: PoolPriceReadError["reason"];
  if (error instanceof PoolPriceReadError) reason = error.reason;
  else {
    const code = normalizePinnedEvmReadFailure(error, context.signal);
    if (code === "chain_response_unavailable" || code === "source_unavailable" || code === "source_inconsistent" || code === "rate_limited") reason = code;
    else throw error;
  }
  return { status: poolPriceFailureStatus(reason), candidate, reason };
};

const readPoolPrices = async (input: {
  reads: PoolPriceReadPort; context: ChainInvocationContext; block: CanonicalBlock; candidates: readonly PricedPool["candidate"][];
  base: AssetIdentity; quote: Erc20AssetIdentity; baseDecimals: number; quoteDecimals: number;
}): Promise<PricedPool[]> => {
  const session = input.reads.createSession(input.context, input.block);
  const pools: PricedPool[] = [];
  for (const candidate of input.candidates) {
    input.context.signal.throwIfAborted();
    if (candidate.status === "unsupported") { pools.push({ status: "unsupported", candidate }); continue; }
    if (candidate.status === "invalid") { pools.push({ status: "invalid", candidate, reason: "pool_identity_mismatch" }); continue; }
    try {
      if (candidate.protocol === null) throw new TypeError("Admitted candidate has no protocol.");
      const state = await session.read({ protocol: candidate.protocol, poolId: candidate.poolId, base: input.base, quote: input.quote });
      pools.push({ status: "verified", candidate, state,
        price: priceFromPoolState(state, input.base, input.baseDecimals, input.quoteDecimals) });
    } catch (error) { pools.push(classifyPoolFailure(error, input.context, candidate)); }
  }
  return pools;
};

export const createMarketPriceApplication = (dependencies: MarketPriceDependencies): MarketPriceApplicationPort => {
  const owner = new CapabilityReadExecutionOwner(dependencies.admission, poolPricesErrorRegistry, dependencies.ownerSignal);
  const executePrices = async (
    request: PoolPricesInput,
    context: HandlerInvocationContext<InvocationBoundaryPorts>, observations: ObservationWriter,
  ) => {
    try {
      const chainId = request.chainId ?? productChainId;
      if (chainId !== context.chainScope) return failure("invalid_input");
      if (chainId === ethereumMainnetId) {
        if (!isNativeMarketRequest(request)) return {status: "success" as const, data: {chainId, status: "market_unavailable" as const, reason: "no_registered_market" as const}};
        const reads = dependencies.ethereumNetwork?.reads;
        if (!reads) return failure("chain_response_unavailable");
        const data = await dependencies.chainInvocations.run(context.signal, async (chainContext): Promise<EthereumPriceData> => {
          const block = await reads.currentBlockReads.resolveCurrentBlock(chainContext);
          const selection = {chainId, baseAsset: ethereumMarketAssets[0].asset, quoteAsset: ethereumUsdc,
            coverage: "product_selected" as const, block: block.anchor};
          const unit = await reads.protocolReads.readTokenDecimals(chainContext, block, ethereumUsdc.address);
          if (unit.status !== "observed") {
            return {...selection, status: "asset_unavailable", reason: "token_decimals_unavailable"};
          }
          const quoteDecimals = Number(unit.value);
          if (quoteDecimals !== ethereumUsdcDecimals) {
            return {...selection, status: "asset_unavailable", reason: "token_decimals_inconsistent",
              expectedQuoteDecimals: ethereumUsdcDecimals, observedQuoteDecimals: quoteDecimals};
          }
          const baseDecimals = Number(nativeAssetUnitFor(chainId)!.decimals);
          const pools = await readPoolPrices({reads: reads.poolReads, context: chainContext, block, candidates: [ethereumPriceCandidate],
            base: selection.baseAsset, quote: ethereumUsdc, baseDecimals: baseDecimals, quoteDecimals});
          return {...selection, status: "available", baseDecimals, quoteDecimals, pools};
        });
        const target = observations.bind(poolPricesEvidence.stateTarget);
        observations.record(target.slot, {source: reads.poolReads.observationAuthority,
          claims: [{role: target.roles.value, value: selectedPoolObservation(data), chainAnchor: data.block}]});
        return {status: "success" as const, data};
      }
      if (isNativeMarketRequest(request)) return {status: "success" as const, data: {chainId, status: "market_unavailable" as const, reason: "no_registered_market" as const}};
      let candidateAuthority: import("../core/index.js").ObservationAuthority | undefined;
      const official = await dependencies.officialAssets.synchronize(context.signal);
      if (official.status === "unavailable") return failure(official.reason);
      const data = await dependencies.chainInvocations.run(context.signal, async (chainContext): Promise<RobinhoodPriceData> => {
        const snapshot = projectOfficialAssetSnapshotEvidence(official.snapshot);
        const matches = official.snapshot.members.filter((member) => "symbol" in request
          ? member.sourceSymbol === request.symbol : "tokenAddress" in request && member.contractAddress === request.tokenAddress);
        if (matches.length !== 1) return {
          chainId, status: "selection_unavailable", snapshot,
          reason: matches.length === 0 ? "official_asset_not_found" : "official_asset_ambiguous", candidates: matches,
        };
        const member = matches[0]!;
        if (!isActiveOfficialAsset(member)) return {
          chainId, status: "selection_unavailable", snapshot, reason: "official_asset_not_active", candidates: matches,
        };
        const sourceObservation = await dependencies.source.read(member.contractAddress, chainContext.signal);
        const source = admitPoolCandidateSourceResult(member.contractAddress, sourceObservation.result);
        assertObservationAuthorityRegistrationOwns(dependencies.source.observationAuthorityRegistration,
          sourceObservation.observationAuthority, "web_api", source.reference);
        candidateAuthority = sourceObservation.observationAuthority;
        const block = await dependencies.currentBlockReads.resolveCurrentBlock(chainContext);
        const verification = await dependencies.officialAssetReads.verifyAtBlock(member, block, chainContext);
        if (verification.status === "unavailable") return {
          chainId, status: "asset_unavailable", snapshot, member, source, block: block.anchor, verification, reason: "stock_factory_unavailable",
        };
        const stock = await dependencies.protocolReads.readTokenDecimals(chainContext, block, member.contractAddress);
        const quote = await dependencies.protocolReads.readTokenDecimals(chainContext, block, productUsdgAsset.address);
        if (stock.status === "reverted" || quote.status === "reverted") return {
          chainId, status: "asset_unavailable", snapshot, member, source, block: block.anchor, verification, reason: "token_decimals_unavailable",
        };
        const baseDecimals = Number(stock.value); const quoteDecimals = Number(quote.value);
        const baseAsset = {kind: "erc20" as const, chainId, address: member.contractAddress};
        const pools = await readPoolPrices({reads: dependencies.poolReads, context: chainContext, block, candidates: source.candidates,
          base: baseAsset, quote: productUsdgAsset, baseDecimals: baseDecimals, quoteDecimals});
        return { chainId, baseAsset, quoteAsset: productUsdgAsset, status: "available", snapshot, member, source, block: block.anchor, verification, baseDecimals, quoteDecimals, pools };
      });
      const stages = marketPriceEvidenceStages(data);
      for (const name of ["official", "candidates", "asset", "pools"] as const) {
        const stage = stages[name];
        if (stage.claim === undefined) continue;
        const source = name === "official" ? dependencies.officialAssetObservationAuthority
          : name === "candidates" ? candidateAuthority : name === "pools" ? dependencies.poolReads.observationAuthority : dependencies.protocolReads.observationAuthority;
        if (source === undefined) throw new TypeError("A price observation has no owning source.");
        const bound = observations.bind(poolPricesEvidence.targets[name]);
        observations.record(bound.slot, { source, claims: [{ role: bound.roles.value!, value: stage.claim,
          ...(stage.block === undefined ? {} : { chainAnchor: stage.block }) }] });
      }
      return { status: "success" as const, data };
    } catch (error) { return mapFailure(error, context.signal); }
  };
  const bindNetwork = (scope: Pick<MarketPriceDependencies, "invocationAuthority" | "invocationPorts">) => {
    const prices = bindCapability({
      definition: poolPricesCapability, errorRegistry: poolPricesErrorRegistry,
      invocationAuthority: scope.invocationAuthority, executionOwner: owner,
      createInvocationPorts: () => scope.invocationPorts, handler: executePrices,
    });
    const tokens = bindCapability({
      definition: marketAssetsCapability, errorRegistry: poolPricesErrorRegistry,
      invocationAuthority: scope.invocationAuthority, executionOwner: owner,
      createInvocationPorts: () => scope.invocationPorts,
      handler: async (request, context, observations) => {
        try {
          const chainId = request.chainId ?? productChainId;
          if (chainId !== context.chainScope) return failure("invalid_input");
          if (chainId === ethereumMainnetId) return {status: "success" as const, data: {...ethereumCatalog, assets: [...ethereumMarketAssets]}};
          const official = await dependencies.officialAssets.synchronize(context.signal);
          if (official.status === "unavailable") return failure(official.reason);
          const data = { chainId, snapshot: projectOfficialAssetSnapshotEvidence(official.snapshot), members: [...official.snapshot.members] };
          const bound = observations.bind(marketAssetsEvidence.target);
          observations.record(bound.slot, { source: dependencies.officialAssetObservationAuthority,
            claims: [{ role: bound.roles.value, value: captureCanonicalJson(data) }] });
          return { status: "success" as const, data };
        } catch (error) { return mapFailure(error, context.signal); }
      },
    });
    return Object.freeze({prices, tokens});
  };
  return Object.freeze({...bindNetwork(dependencies),
    ...(dependencies.ethereumNetwork && {ethereum: bindNetwork(dependencies.ethereumNetwork)}), close: () => owner.close()});
};
