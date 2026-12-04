import { createEvidenceConclusionSetDeclaration, captureCanonicalJson, createEvidenceFactIdentityDeclaration, createEvidenceObservationTargetDeclaration, createExactConclusionIdentityDeclaration, staticScopeExclusionSchema, type CapabilityId, type EvidenceReplayBinder, type EvidenceReplayDeclaration, type FactRequirement, type ObservationExpectation, type Freshness } from "../core/client.js";
import { createEvmEvidenceReplayDefinition } from "../evm/evidence-replay.js";
import {type ChainAnchor} from "../evm/primitives.js";
import type { PoolPricesData, PoolPricesInput, MarketAssetsData } from "./result.js";

import {createMarketListingEvidence, createMarketScopeEvidence, marketScopeConclusion, officialMarketSource} from "../registry/market-scope-evidence.js";
import {isNativeMarketRequest, type RobinhoodPriceData, type EthereumPriceData} from "./result.js";
import {ethereumMainnetId} from "../registry/client.js";

export const poolSpotPriceScope = "Pool spot prices use quote-token units. Execution and price impact require a separate trade quote. Equity prices and USD conversions are outside this calculation.";

const exclusions = Object.freeze([
  { id: "complete_market_inventory", message: "Candidate-source coverage does not establish every pool or the best market price." },
  { id: "execution_quote", message: poolSpotPriceScope },
  { id: "transaction_authority", message: "This read grants no transaction, signing or wallet authority." },
].map((value) => Object.freeze(staticScopeExclusionSchema.parse(value))));

type Stage = Readonly<{
  claim?: ReturnType<typeof captureCanonicalJson>;
  block?: ChainAnchor;
  outcome: FactRequirement["outcome"];
  source?: ObservationExpectation["source"];
  freshness: Freshness["ruleId"];
}>;
export const marketPriceEvidenceStages = (data: RobinhoodPriceData) => {
  const official: Stage = {
    claim: captureCanonicalJson({ snapshot: data.snapshot,
      members: data.status === "selection_unavailable" ? data.candidates : [data.member] }),
    outcome: "observed", source: officialMarketSource, freshness: "official_asset_snapshot_current",
  };
  const candidates: Stage = data.status === "selection_unavailable"
    ? { outcome: "not_requested", freshness: official.freshness }
    : { claim: captureCanonicalJson(data.source), outcome: "observed",
        source: { sourceClass: "web_api", owner: data.source.sourceOwner, reference: data.source.reference },
        freshness: "pool_candidate_source_observed" };
  const asset: Stage = data.status === "selection_unavailable"
    ? { outcome: "not_requested", freshness: official.freshness }
    : { claim: captureCanonicalJson({ verification: data.verification,
        decimals: data.status === "available" ? { stock: data.baseDecimals, quote: data.quoteDecimals }
          : { reason: data.reason } }), block: data.block,
        outcome: data.status === "available" ? "observed" : "source_failed", freshness: "chain_anchor_exact" };
  const attempted = data.status === "available" ? data.pools.filter((row) => row.candidate.status === "candidate") : [];
  const pools: Stage = attempted.length === 0
    ? { outcome: "not_requested", freshness: candidates.claim === undefined ? official.freshness : candidates.freshness }
    : { claim: captureCanonicalJson(attempted.map((row) => ({
        poolId: row.candidate.poolId, protocol: row.candidate.protocol,
        ...(row.status === "verified" ? { state: row.state, price: row.price }
          : { status: row.status, ...("reason" in row ? { reason: row.reason } : {}) }),
      }))), block: (data as Extract<PoolPricesData, { status: "available" }>).block,
        outcome: attempted.every((row) => row.status === "verified") ? "observed" : "source_failed",
        freshness: "chain_anchor_exact" };
  return { official, candidates, asset, pools } as const;
};

export const selectedPoolObservation = (data: EthereumPriceData) => {
  const subject = {block: data.block, baseAsset: data.baseAsset, quoteAsset: data.quoteAsset};
  if (data.status === "available") return captureCanonicalJson({...subject, quoteDecimals: data.quoteDecimals, rows: data.pools});
  if (data.reason === "token_decimals_inconsistent") {
    return captureCanonicalJson({...subject, quoteDecimals: data.observedQuoteDecimals});
  }
  return captureCanonicalJson({...subject, reason: data.reason});
};

const selectedPoolOutcome = (data: Exclude<PoolPricesData, RobinhoodPriceData>): FactRequirement["outcome"] => {
  if (data.status === "market_unavailable") return "not_present";
  if (data.status === "asset_unavailable") return data.reason === "token_decimals_inconsistent" ? "source_inconsistent" : "source_failed";
  return data.pools.every(row => row.status === "verified") ? "observed" : "source_failed";
};

export const createMarketPriceEvidence = (capabilityId: CapabilityId) => {
  const names = ["official", "candidates", "asset", "pools"] as const;
  const conclusions = {
    official: createExactConclusionIdentityDeclaration("official_asset_membership_observed"),
    candidates: createExactConclusionIdentityDeclaration("pool_candidates_observed"),
    asset: createExactConclusionIdentityDeclaration("price_asset_inputs_verified"),
    pools: createExactConclusionIdentityDeclaration("pool_price_reads_complete"),
  };
  const requested = marketScopeConclusion();
  const poolState = createExactConclusionIdentityDeclaration("selected_market_price");
  const robinhood = createEvidenceConclusionSetDeclaration(Object.values(conclusions));
  const selected = createEvidenceConclusionSetDeclaration([poolState]);
  const definition = createEvmEvidenceReplayDefinition({capabilityId, conclusions: [requested], conclusionSets: [robinhood, selected], warningCodes: []});
  const scope = createMarketScopeEvidence(definition, requested);
  const stateFact = createEvidenceFactIdentityDeclaration(definition, "selected_pool_state");
  const stateTarget = createEvidenceObservationTargetDeclaration(definition, {slotId: "selected_pool_state", fact: stateFact,
    kind: "source", purpose: "selected_pool_state", sourceClass: "chain_rpc", roles: {value: "selected_pool_state"}});

  const facts = Object.fromEntries(names.map((name) => [name, createEvidenceFactIdentityDeclaration(definition, name)])) as
    Record<typeof names[number], ReturnType<typeof createEvidenceFactIdentityDeclaration>>;
  const targets = Object.fromEntries(names.map((name) => [name, createEvidenceObservationTargetDeclaration(definition, {
    slotId: name, fact: facts[name], kind: "source", purpose: name,
    sourceClass: name === "official" || name === "candidates" ? "web_api" : "chain_rpc", roles: { value: name },
  })])) as Record<typeof names[number], ReturnType<typeof createEvidenceObservationTargetDeclaration<{ value: string }>>>;
  const declaration = (_input: PoolPricesInput, data: PoolPricesData, binder: EvidenceReplayBinder): EvidenceReplayDeclaration => {
    const base = scope.declaration(_input, binder);
    if (!("snapshot" in data)) {
      const live = data.status !== "market_unavailable";
      const target = binder.bind(stateTarget);
      const outcome = selectedPoolOutcome(data);
      return {...base, conclusionSet: selected,
        observationExpectations: [...base.observationExpectations, ...(live ? [{slot: target.slot,
          claims: [{role: target.roles.value, value: selectedPoolObservation(data), chainAnchor: data.block}]}] : [])],
        factRequirements: [...base.factRequirements, {fact: stateFact, outcome, observationSlots: [target.slot],
          requiredObservationSlots: live ? [target.slot] : [], minimumObservationCount: live ? 1 : 0}],
        conclusionDrafts: [...base.conclusionDrafts, {conclusion: poolState, outcomeFact: stateFact,
          evidenceFacts: [live ? stateFact : scope.fact], freshnessRuleId: live ? "chain_anchor_exact" : "validated_input_current"}],
      };
    }
    const stages = marketPriceEvidenceStages(data);
    const bound = Object.fromEntries(names.map((name) => [name, binder.bind(targets[name])])) as
      Record<typeof names[number], ReturnType<typeof binder.bind<typeof targets.official>>>;
    const support = (name: typeof names[number]) => stages[name].claim !== undefined ? name
      : name === "pools" && stages.candidates.claim !== undefined ? "candidates" : "official";
    return {
      conclusionSet: robinhood,
      observationExpectations: [...base.observationExpectations, ...names.flatMap((name): ObservationExpectation[] => {
        const stage = stages[name];
        return stage.claim === undefined ? [] : [{ slot: bound[name].slot,
          ...(stage.source === undefined ? {} : { source: stage.source }),
          claims: [{ role: bound[name].roles.value!, value: stage.claim,
            ...(stage.block === undefined ? {} : { chainAnchor: stage.block }) }] }];
      })], observationReferences: [],
      factRequirements: [...base.factRequirements, ...names.map((name) => ({ fact: facts[name], outcome: stages[name].outcome,
        observationSlots: [bound[name].slot], requiredObservationSlots: stages[name].claim === undefined ? [] : [bound[name].slot],
        minimumObservationCount: stages[name].claim === undefined ? 0 : 1 }))],
      conclusionDrafts: [...base.conclusionDrafts, ...names.map((name) => ({ conclusion: conclusions[name], outcomeFact: facts[name],
        evidenceFacts: [facts[support(name)]], freshnessRuleId: stages[name].freshness }))], warningRequirements: [],
    };
  };
  return Object.freeze({ definition, targets, stateTarget, declaration, observationTargets: (input: PoolPricesInput) => input.chainId === ethereumMainnetId || isNativeMarketRequest(input)
    ? [scope.target, stateTarget] : [scope.target, ...Object.values(targets)], staticScopeExclusions: exclusions });
};

export const createMarketAssetsEvidence = (capabilityId: CapabilityId) => {
  const listing = createMarketListingEvidence({capabilityId, officialConclusionId: "official_asset_catalog_observed", officialFactId: "official_catalog"});
  return Object.freeze({
    definition: listing.definition, target: listing.target,
    observationTargets: (input: {chainId?: string | undefined}) => listing.targetsFor(input.chainId !== ethereumMainnetId),
    staticScopeExclusions: exclusions,
    declaration: (input: {chainId?: import("../evm/identities.js").EvmChainId | undefined}, data: MarketAssetsData, binder: EvidenceReplayBinder) =>
      listing.declare(input, "snapshot" in data ? captureCanonicalJson(data) : undefined, binder),
  });
};
