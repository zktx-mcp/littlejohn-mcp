import { captureCanonicalJson, createEvidenceFactIdentityDeclaration, createEvidenceObservationTargetDeclaration, createExactConclusionIdentityDeclaration, createEvidenceConclusionSetDeclaration, staticScopeExclusionSchema, type EvidenceReplayBinder, type EvidenceReplayDeclaration, type ObservationExpectation, type FactRequirement, type ConclusionDraft } from "../core/client.js";
import { createEvmEvidenceReplayDefinition } from "../evm/evidence-replay.js";
import { transactionContractSourceClaim } from "../intelligence/transaction-contracts.js";
import type { ExchangeObservation } from "./observation.js";
import type { FeeReplacementObservation } from "./replacement-contract.js";
import type {EthereumTransactionObservation} from "./ethereum-observation.js";
import {createValidatedInputEvidenceFragment,ethereumMainnetId,nativeAssetUnitFor} from "../registry/client.js";
import { uniswapV4ContractRoles } from "../protocols/uniswap-v4/contract-profile.js";

const observed = createExactConclusionIdentityDeclaration("exchange_inputs_observed");
const official = createExactConclusionIdentityDeclaration("exchange_official_asset_observed");
const usdg = createExactConclusionIdentityDeclaration("exchange_usdg_observed");
const wallet = createExactConclusionIdentityDeclaration("exchange_wallet_observed");
const pending = createExactConclusionIdentityDeclaration("exchange_pending_nonce_observed");
const sources = createExactConclusionIdentityDeclaration("exchange_contract_sources_observed");
const stockConclusions = createEvidenceConclusionSetDeclaration([official]);
const usdgConclusions = createEvidenceConclusionSetDeclaration([usdg]);
export const exchangeObservationCapabilityId = "exchange.observation" as const;
const definition = createEvmEvidenceReplayDefinition({
  capabilityId: exchangeObservationCapabilityId,
  conclusions: [observed, wallet, pending, sources], conclusionSets: [stockConclusions, usdgConclusions], warningCodes: [],
});

const target = (id: string, sourceClass: "chain_rpc" | "web_api" | "wallet_session" | "contract_verification_service", purpose = id) => {
  const fact = createEvidenceFactIdentityDeclaration(definition, id);
  return Object.freeze({ fact, declaration: createEvidenceObservationTargetDeclaration(definition, {
    slotId: id, fact, kind: "source", purpose, sourceClass, roles: { value: id },
  }) });
};

const chain = target("exchange_chain", "chain_rpc");
const officialTarget = target("exchange_official", "web_api");
const walletTarget = target("exchange_wallet", "wallet_session");
const pendingTarget = target("exchange_pending_nonce", "chain_rpc", "pending_account_nonce");
const contracts = Object.freeze(uniswapV4ContractRoles.map((role) => ({
  role,
  chain: target(`${role}_chain`, "chain_rpc"),
  target: target(`${role}_source`, "contract_verification_service"),
  implementation: target(`${role}_implementation`, "contract_verification_service"),
})));

type TransactionObservation = ExchangeObservation | FeeReplacementObservation;
export const exchangeChainClaim = (data: TransactionObservation) => {
  const { pendingNonce: _pending, ...state } = data.state;
  return captureCanonicalJson({
    block: data.block, intent: data.intent, state,
    ...("replacement" in data ? { replacement: data.replacement, conditions: data.conditions, tokenUnits: data.tokenUnits } :
      { pool: data.pool, displayScaling: data.displayScaling, quote: data.quote,
        ...(data.predecessor === undefined ? {} : { predecessor: data.predecessor }) }),
    ...(data.official === null ? {} : { verification: data.official.verification }),
    kind: data.kind, gasLimit: data.gasLimit, simulation: data.simulation,
    walletRequestCommitment: data.walletRequestCommitment,
  });
};
export const exchangeOfficialClaim = (data: TransactionObservation) => {
  if (data.official === null) throw new TypeError("No StockFactory attribution applies to this transaction.");
  return captureCanonicalJson({ member: data.official.member, snapshot: data.official.snapshot });
};
export const exchangeWalletClaim = (data: TransactionObservation) => captureCanonicalJson({
  account: data.connection.account, expiresAt: data.connection.expiresAt, method: data.connection.method,
});
export const exchangePendingNonceClaim = (data: TransactionObservation) => captureCanonicalJson({ account: data.intent.account, nonce: data.state.pendingNonce,
  ...("replacement" in data ? { replacement: data.replacement } : data.predecessor === undefined ? {} : { predecessor: data.predecessor }) });
export const exchangeContractChainClaim = (facts: ExchangeObservation["contracts"][number]["facts"]) => captureCanonicalJson({
  chainId: facts.chainId, target: facts.target, block: facts.block,
  targetRuntimeCode: facts.targetRuntimeCode, proxy: facts.proxy, controls: facts.controls,
});

const declaration = (_input: unknown, data: TransactionObservation, binder: EvidenceReplayBinder): EvidenceReplayDeclaration => {
  const expectations: ObservationExpectation[] = [];
  const requirements: FactRequirement[] = [];
  const chainFacts: FactRequirement["fact"][] = [];
  const sourceFacts: FactRequirement["fact"][] = [];
  const add = (entry: ReturnType<typeof target>, value: ReturnType<typeof captureCanonicalJson>, anchored: boolean) => {
    const bound = binder.bind(entry.declaration);
    expectations.push({ slot: bound.slot, claims: [{ role: bound.roles.value, value, ...(anchored ? { chainAnchor: data.block } : {}) }] });
    requirements.push({ fact: entry.fact, outcome: "observed", observationSlots: [bound.slot], requiredObservationSlots: [bound.slot], minimumObservationCount: 1 });
  };
  add(chain, exchangeChainClaim(data), true); chainFacts.push(chain.fact);
  if (data.official !== null) add(officialTarget, exchangeOfficialClaim(data), false);
  add(walletTarget, exchangeWalletClaim(data), false);
  add(pendingTarget, exchangePendingNonceClaim(data), false);
  for (const entry of contracts) {
    const facts = data.contracts.find((contract) => contract.role === entry.role)?.facts;
    if (facts === undefined) continue;
    add(entry.chain, exchangeContractChainClaim(facts), true); chainFacts.push(entry.chain.fact);
    add(entry.target, transactionContractSourceClaim(facts, "target"), true); sourceFacts.push(entry.target.fact);
    if (facts.sources.some((source) => source.role === "implementation")) {
      add(entry.implementation, transactionContractSourceClaim(facts, "implementation"), true);
      sourceFacts.push(entry.implementation.fact);
    }
  }
  const conclusions: ConclusionDraft[] = [
    { conclusion: observed, outcomeFact: chain.fact, evidenceFacts: chainFacts, freshnessRuleId: "chain_anchor_exact" },
    data.official === null
      ? { conclusion: usdg, outcomeFact: chain.fact, evidenceFacts: chainFacts, freshnessRuleId: "chain_anchor_exact" }
      : { conclusion: official, outcomeFact: officialTarget.fact, evidenceFacts: [officialTarget.fact], freshnessRuleId: "official_asset_snapshot_current" },
    { conclusion: wallet, outcomeFact: walletTarget.fact, evidenceFacts: [walletTarget.fact], freshnessRuleId: "wallet_session_current" },
    { conclusion: pending, outcomeFact: pendingTarget.fact, evidenceFacts: [pendingTarget.fact], freshnessRuleId: "pending_nonce_observed" },
    { conclusion: sources, outcomeFact: sourceFacts[0]!, evidenceFacts: sourceFacts, freshnessRuleId: "contract_source_at_chain_anchor" },
  ];
  return { conclusionSet: data.official === null ? usdgConclusions : stockConclusions,
    observationExpectations: expectations, observationReferences: [], factRequirements: requirements, conclusionDrafts: conclusions, warningRequirements: [] };
};

export const exchangeObservationEvidence = Object.freeze({
  definition, chain, official: officialTarget, wallet: walletTarget, pending: pendingTarget, contracts,
  observationTargets: (_input: unknown) => [chain.declaration, officialTarget.declaration, walletTarget.declaration, pendingTarget.declaration,
    ...contracts.flatMap((entry) => [entry.chain.declaration, entry.target.declaration, entry.implementation.declaration])],
  declaration,
  staticScopeExclusions: [
    { id: "broadcast_or_receipt", message: "This observation does not establish Wallet approval, broadcast, execution or a receipt." },
    { id: "future_state", message: "Observed execution inputs do not guarantee later state or a future successful transaction." },
    { id: "all_pending_transactions", message: "The endpoint's pending nonce is not proof that every pending transaction is known." },
    { id: "simulation_trace", message: "A successful call simulation is not an observed transaction trace or an actual asset delta." },
  ].map((value) => staticScopeExclusionSchema.parse(value)),
});

const execution = createExactConclusionIdentityDeclaration("ethereum_exchange_inputs_observed");
const ethereumWallet = createExactConclusionIdentityDeclaration("exchange_wallet_observed");
const ethereumPending = createExactConclusionIdentityDeclaration("exchange_pending_nonce_observed");
const ethereumRequest = createExactConclusionIdentityDeclaration("ethereum_exchange_request_validated");
const ethereumDefinition = createEvmEvidenceReplayDefinition({
  capabilityId:exchangeObservationCapabilityId, conclusions:[ethereumRequest,execution,ethereumWallet,ethereumPending], warningCodes:[],
});
const ethereumInput = createValidatedInputEvidenceFragment(ethereumDefinition,{
  factId:"ethereum_exchange_request",slotId:"ethereum_exchange_request",purpose:"ethereum_exchange_request",roleId:"ethereum_exchange_request",
});
const ethereumSources = {
  execution:{id:"ethereum_exchange_chain",sourceClass:"chain_rpc",conclusion:execution,freshness:"chain_anchor_exact"},
  wallet:{id:"exchange_wallet",sourceClass:"wallet_session",conclusion:ethereumWallet,freshness:"wallet_session_current"},
  pending:{id:"exchange_pending_nonce",sourceClass:"chain_rpc",conclusion:ethereumPending,freshness:"pending_nonce_observed"},
  unit:{id:"ethereum_native_unit",sourceClass:"official_document"},
} as const;
export const ethereumEvidenceTargets = Object.entries(ethereumSources).map(([name, spec]) => {
  const fact=createEvidenceFactIdentityDeclaration(ethereumDefinition,spec.id);
  return {name:name as keyof typeof ethereumSources, ...spec, fact, declaration:createEvidenceObservationTargetDeclaration(ethereumDefinition,{
    slotId:spec.id,fact,kind:"source",purpose:name==="pending"?"pending_account_nonce":spec.id,sourceClass:spec.sourceClass,roles:{value:spec.id},
  })};
});
const observedClaim = (key: keyof typeof ethereumSources, data: EthereumTransactionObservation) => {
  if (key==="wallet") return captureCanonicalJson({
    account:data.connection.account,expiresAt:data.connection.expiresAt,method:data.connection.method,
  });
  if (key==="pending") return captureCanonicalJson({
    account:data.intent.account,nonce:data.state.pendingNonce,
    ...("replacement" in data ? {replacement:data.replacement} : data.predecessor ? {predecessor:data.predecessor} : {}),
  });
  if (key==="unit") return captureCanonicalJson(nativeAssetUnitFor(ethereumMainnetId));
  const {pendingNonce: _pending, ...state}=data.state;
  return captureCanonicalJson({
    block:data.block, deployment:data.deployment, state, kind:data.kind,
    ...("replacement" in data ? {conditions:data.conditions,tokenUnits:data.tokenUnits} : {pool:data.pool,quote:data.quote}),
    nativeValue:data.nativeValue, gasLimit:data.gasLimit, simulation:data.simulation, walletRequestCommitment:data.walletRequestCommitment,
  });
};
export const ethereumEvidenceClaim = (slot: (typeof ethereumEvidenceTargets)[number], data: EthereumTransactionObservation, target: ReturnType<EvidenceReplayBinder["bind"]>) => ({
  role:target.roles["value"]!,value:observedClaim(slot.name,data),...(slot.name==="execution"?{chainAnchor:data.block}:{}),
});

export const ethereumExchangeEvidence = {
  definition:ethereumDefinition, staticScopeExclusions:exchangeObservationEvidence.staticScopeExclusions,
  observationTargets: () => [ethereumInput.target,...ethereumEvidenceTargets.map(entry=>entry.declaration)],
  declaration(input: unknown,data: EthereumTransactionObservation,binder:EvidenceReplayBinder): EvidenceReplayDeclaration {
    const request = binder.bind(ethereumInput.target);
    const entries=ethereumEvidenceTargets.map(entry=>({entry,target:binder.bind(entry.declaration)}));
    return {
      observationExpectations:[{slot:request.slot,claims:[{role:request.roles.input,value:captureCanonicalJson(input)}]},
        ...entries.map(({entry,target})=>({slot:target.slot,claims:[ethereumEvidenceClaim(entry,data,target)]}))],
      observationReferences:[],
      factRequirements:[{fact:ethereumInput.fact,outcome:ethereumInput.outcome,observationSlots:[request.slot],
        requiredObservationSlots:[request.slot],minimumObservationCount:1},
        ...entries.map(({entry,target}): FactRequirement=>({fact:entry.fact,outcome:"observed",observationSlots:[target.slot],
          requiredObservationSlots:[target.slot],minimumObservationCount:1}))],
      conclusionDrafts:[{conclusion:ethereumRequest,outcomeFact:ethereumInput.fact,evidenceFacts:[ethereumInput.fact],
        freshnessRuleId:ethereumInput.freshnessRuleId},
        ...entries.flatMap(({entry})=>"conclusion" in entry ? [{conclusion:entry.conclusion,outcomeFact:entry.fact,evidenceFacts:[entry.fact],
          freshnessRuleId:entry.freshness}] : [])],warningRequirements:[],
    };
  },
};
