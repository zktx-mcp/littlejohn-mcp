import {captureCanonicalJson, createEvidenceConclusionSetDeclaration, createEvidenceFactIdentityDeclaration,
  createEvidenceObservationTargetDeclaration, createExactConclusionIdentityDeclaration, sourceReferenceSchema,
  type CanonicalJson, type EvidenceReplayBinder,
  type EvidenceReplayDefinition, type EvidenceReplayDeclaration} from "../core/client.js";
import {createEvmEvidenceReplayDefinition} from "../evm/evidence-replay.js";
import {officialAssetSourceDefinition} from "./official-asset-contract.js";
import {createValidatedInputEvidenceFragment} from "./validated-input-evidence.js";

export const marketScopeConclusion = () => createExactConclusionIdentityDeclaration("market_request_scoped");

export const createMarketScopeEvidence = (definition: EvidenceReplayDefinition, conclusion: ReturnType<typeof marketScopeConclusion>) => {
  const inputFact = createValidatedInputEvidenceFragment(definition, {
    factId: "market_request", slotId: "market_request", purpose: "market_request", roleId: "market_request",
  });
  return {
    target: inputFact.target, fact: inputFact.fact,
    declaration(input: unknown, binder: EvidenceReplayBinder): EvidenceReplayDeclaration {
      const target = binder.bind(inputFact.target);
      return {
        observationExpectations: [{slot: target.slot, claims: [{role: target.roles.input, value: captureCanonicalJson(input)}]}],
        observationReferences: [],
        factRequirements: [{fact: inputFact.fact, outcome: "validated_input", observationSlots: [target.slot],
          requiredObservationSlots: [target.slot], minimumObservationCount: 1}],
        conclusionDrafts: [{conclusion, outcomeFact: inputFact.fact, evidenceFacts: [inputFact.fact], freshnessRuleId: "validated_input_current"}],
        warningRequirements: [],
      };
    },
  };
};

export const officialMarketSource = Object.freeze({
  sourceClass: "web_api" as const,
  owner: officialAssetSourceDefinition.sourceOwner,
  reference: sourceReferenceSchema.parse({kind: "public", sourceId: officialAssetSourceDefinition.sourceId, uri: officialAssetSourceDefinition.sourceUri}),
});

export const createMarketListingEvidence = (options: {
  capabilityId: string; officialConclusionId: string; officialFactId: string;
}) => {
  const scoped = marketScopeConclusion();
  const observed = createExactConclusionIdentityDeclaration(options.officialConclusionId);
  const inputSet = createEvidenceConclusionSetDeclaration([scoped]);
  const officialSet = createEvidenceConclusionSetDeclaration([observed]);
  const definition = createEvmEvidenceReplayDefinition({
    capabilityId: options.capabilityId, conclusions: [], conclusionSets: [inputSet, officialSet], warningCodes: [],
  });
  const scope = createMarketScopeEvidence(definition, scoped);
  const fact = createEvidenceFactIdentityDeclaration(definition, options.officialFactId);
  const target = createEvidenceObservationTargetDeclaration(definition, {
    slotId: options.officialFactId, fact, kind: "source", purpose: options.officialFactId,
    sourceClass: "web_api", roles: {value: options.officialFactId},
  });
  return Object.freeze({
    definition, target,
    targetsFor(usesOfficialCatalog: boolean) { return usesOfficialCatalog ? [target] : [scope.target]; },
    declare(input: unknown, officialClaim: CanonicalJson | undefined, binder: EvidenceReplayBinder): EvidenceReplayDeclaration {
      if (officialClaim === undefined) return {...scope.declaration(input, binder), conclusionSet: inputSet};
      const bound = binder.bind(target);
      return {
        conclusionSet: officialSet,
        observationExpectations: [{slot: bound.slot, source: officialMarketSource, claims: [{role: bound.roles.value, value: officialClaim}]}],
        observationReferences: [],
        factRequirements: [{fact, outcome: "observed", observationSlots: [bound.slot], requiredObservationSlots: [bound.slot], minimumObservationCount: 1}],
        conclusionDrafts: [{conclusion: observed, outcomeFact: fact, evidenceFacts: [fact], freshnessRuleId: "official_asset_snapshot_current"}],
        warningRequirements: [],
      };
    },
  });
};
