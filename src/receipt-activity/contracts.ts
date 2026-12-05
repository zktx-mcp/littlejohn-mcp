import {createEvidenceObservationId, createEvidenceSourceRecordDigest, createEvidenceReplayBinder, createEvidenceReplayLayout} from "../core/client.js";
import {createEvmEvidenceSchemaSet} from "../evm/evidence.js";
import {createEvmCapabilitySuccessSchema} from "../evm/capability.js";
import { z } from "zod";
import { canonicalJsonStringify, captureCanonicalJson, createEvidenceFactIdentityDeclaration, createEvidenceObservationTargetDeclaration, createExactConclusionIdentityDeclaration, hash32Schema, jsonObject, parseCapabilitySuccess, staticScopeExclusionSchema, utcTimestampSchema, utf8ByteLength, getCapabilityDefinitionSnapshot, type CapabilitySuccess, type EvidenceReplayBinder, type ObservationExpectation, type ObservationReference } from "../core/client.js";
import { createEvmEvidenceReplayDefinition } from "../evm/evidence-replay.js";
import {defineEvmReadCapability} from "../evm/capability.js";
import {evmAccountIdentitySchema, evmAddressSchema, sameEvmAccountIdentity, type EvmAddress} from "../evm/identities.js";
import type {ChainAnchor} from "../evm/primitives.js";
import {uint256DecimalSchema} from "../evm/amounts.js";
import { reviewedRequestReferenceSchema } from "../review/request-reference.js";
import { nativeAssetUnitFor } from "../registry/native-asset.js";
import { compareCanonicalBlocks } from "../chain/block-order.js";
import type {BlockIdentities} from "../chain/block-identities.js";
import { ethereumMainnetId, ethereumUsdc, productChainId } from "../registry/client.js";
import { receiptActivityFailureCodes, ReceiptActivityError } from "./errors.js";
import type { ReceivedWalletTransaction } from "./admission.js";
import {
  unscopedReceiptInspectionDataSchema, qualifiedReceiptInspectionDataSchema, ethereumOrdinaryReceiptInspectionDataSchema, observedReceiptInspectionDataSchema,
  receiptInspectionInputSchema, receiptExecutionFacts, receiptIdentityFacts, receiptLogFacts, receiptQuantityClaim, receiptUnitClaim, receiptFinalityClaimSchema, receiptFinalityClaim,
  receiptAmountsWithUnits, receiptPostStateClaim, receiptPostStateObservationId, compareReceiptRequest, receiptRequestComparisonSchema,
  type IncludedReceiptData, type ReceiptInspectionData, type ReceiptInspectionInput, type ReceiptUnitValue,
} from "./data.js";
import { receiptActivityLimits } from "./limits.js";
import {usesQualifiedEthereumReceipt} from "./verification.js";
import {isAdmittedReceiptUnit, qualifiedReceiptLogFacts} from "./qualified-observations.js";

const conclusion = createExactConclusionIdentityDeclaration("transaction_lookup_observed");
const definition = createEvmEvidenceReplayDefinition({ capabilityId: "transaction.receipt", conclusions: [conclusion], warningCodes: [] });
const target = (name: string, sourceClass: "chain_rpc" | "official_document", purpose = name) => {
  const fact = createEvidenceFactIdentityDeclaration(definition, name);
  return { fact, declaration: createEvidenceObservationTargetDeclaration(definition,
    { slotId: name, fact, kind: "source", purpose, sourceClass, roles: { value: name } }) };
};
const quantity = target("receipt_facts", "chain_rpc", "transaction");
const units = target("receipt_token_units", "chain_rpc");
const native = target("receipt_native_units", "official_document");
const transfers = target("receipt_native_transfers", "chain_rpc");
const finalityTarget = target("receipt_finality", "chain_rpc");
const postState = target("receipt_post_state", "chain_rpc");
// Keep the existing observation ordinals for already admitted rows.
const observationTargets = () => [quantity, units, native, transfers, finalityTarget, postState].map(entry => entry.declaration);
const layout = createEvidenceReplayLayout(definition, observationTargets());
const finalitySlot = createEvidenceReplayBinder(definition, layout).bind(finalityTarget.declaration);

const exclusions = [
  { id: "wallet_private_state", message: "Chain lookup does not reveal Wallet-only signing or queue state." },
  { id: "whole_block_deltas", message: "End-of-block balances and allowances are not transaction-attributable deltas." },
  { id: "native_unit_registry", message: "Native units use the cited chain and Ether denomination definitions, not an ERC-20 decimals call." },
  { id: "receipt_token_units_not_observed", message: "The initial receipt observation reports raw token effects before token-unit and post-state reads." },
].map((value) => staticScopeExclusionSchema.parse(value));
const declaration = (quantityClaim: typeof receiptQuantityClaim) =>
  (_input: ReceiptInspectionInput, data: ReceiptInspectionData, binder: EvidenceReplayBinder) => {
  const expectations: ObservationExpectation[] = [];
  const references: ObservationReference[] = [];
  const entries = [{ target: quantity, value: quantityClaim(data),
    block: data.status === "included" ? data.block : undefined,
    id: data.status === "included" ? data.quantityObservationId : undefined },
    ...(data.status !== "included" ? [] : [
      ...(data.finality.status === "unavailable" ? [] : [{target: finalityTarget, value: captureCanonicalJson(receiptFinalityClaim(data)),
        block: data.block, id: data.finalityObservationId}]),
      ...(data.unitsObservationId === null ? [] : [{ target: units, value: receiptUnitClaim(data), block: data.block, id: data.unitsObservationId }]),
      ...(data.nativeSwap?.transfers ? [{target: transfers, value: captureCanonicalJson(data.nativeSwap.transfers),
        block: data.block, id: data.nativeTransferObservationId}] : []),
      ...(data.metadataComplete && usesQualifiedEthereumReceipt(data) ? [{
        target: postState, value: captureCanonicalJson(receiptPostStateClaim(data)), block: data.block,
        id: receiptPostStateObservationId(data),
      }] : []),
      { target: native, value: captureCanonicalJson(nativeAssetUnitFor(data.block.chainId)), block: undefined, id: data.nativeUnitsObservationId },
    ]),
  ];
  const requirements = entries.map((entry) => {
    const bound = binder.bind(entry.target.declaration);
    expectations.push({ slot: bound.slot, claims: [{ role: bound.roles.value, value: entry.value,
      ...(entry.block === undefined ? {} : { chainAnchor: entry.block }) }] });
    if (entry.id != null) references.push({ observationId: entry.id, slot: bound.slot, role: bound.roles.value });
    return { fact: entry.target.fact, outcome: "observed" as const, observationSlots: [bound.slot], requiredObservationSlots: [bound.slot], minimumObservationCount: 1 };
  });
  return { observationExpectations: expectations, observationReferences: references,
    factRequirements: requirements,
    conclusionDrafts: [{ conclusion, outcomeFact: quantity.fact, evidenceFacts: [quantity.fact],
      freshnessRuleId: data.status === "included" ? "chain_anchor_exact" as const : "pending_transaction_observed" as const }], warningRequirements: [] };
};
export const receiptInspectionEvidence = Object.freeze({
  definition, quantity, units, native, transfers, finalityTarget, postState,
  observationTargets, declaration: declaration(receiptQuantityClaim), staticScopeExclusions: exclusions,
});
const validateReceiptRequest = (input: ReceiptInspectionInput, data: ReceiptInspectionData) => {
    if (input.transactionHash !== data.transactionHash || canonicalJsonStringify(captureCanonicalJson(input.account)) !==
      canonicalJsonStringify(captureCanonicalJson(data.account))) throw new TypeError("Receipt lookup attribution changed.");
    if (data.status === "included" || data.status === "pending") {
      const expected = compareReceiptRequest(input.reference, data.actualRequestCommitment);
      if (data.requestComparison !== expected) throw new TypeError("Receipt comparison has no matching independent reference.");
    }
};
const ordinaryReceiptData = unscopedReceiptInspectionDataSchema.refine(data => data.status !== "included" || !usesQualifiedEthereumReceipt(data));
const qualifiedReceiptData = qualifiedReceiptInspectionDataSchema.refine(usesQualifiedEthereumReceipt);
const ethereumOrdinaryReceiptData = ethereumOrdinaryReceiptInspectionDataSchema.refine(data => data.block.chainId === ethereumMainnetId);
export const receiptInspectionCapability = defineEvmReadCapability<ReceiptInspectionInput, ReceiptInspectionData>({
  capabilityId: "transaction.receipt", contractVersion: "2",
  inputSchema: receiptInspectionInputSchema, dataSchema: ordinaryReceiptData,
  failureCodes: receiptActivityFailureCodes, evidence: receiptInspectionEvidence,
  validateIntrinsicData(data, context) {
    ordinaryReceiptData.parse(data);
    for (const exclusion of exclusions) context.assertDeclaredScopeExclusion(exclusion);
  },
  validateRequest: validateReceiptRequest,
  validateDataContext(data, context) {
    if (data.status === "included" && data.block.blockTimestamp > context.evaluatedAt) throw new TypeError("Receipt block is in the future.");
  },
  validateSuccess(data, context) {
    if (data.account.chainId !== context.chainId) throw new TypeError("Receipt belongs to another chain.");
  },
});
export const qualifiedReceiptInspectionCapability = defineEvmReadCapability<ReceiptInspectionInput, ReceiptInspectionData>({
  capabilityId: "transaction.receipt", contractVersion: "4",
  inputSchema: receiptInspectionInputSchema, dataSchema: qualifiedReceiptData,
  failureCodes: receiptActivityFailureCodes, evidence: receiptInspectionEvidence,
  validateIntrinsicData(data, context) {
    qualifiedReceiptData.parse(data);
    for (const exclusion of exclusions) context.assertDeclaredScopeExclusion(exclusion);
  },
  validateRequest: validateReceiptRequest,
  validateDataContext(data, context) {
    if (data.status !== "included" || data.block.blockTimestamp > context.evaluatedAt) throw new TypeError("Receipt block is invalid.");
  },
  validateSuccess(data, context) {
    if (data.account.chainId !== context.chainId) throw new TypeError("Receipt belongs to another chain.");
  },
});
export const ethereumOrdinaryReceiptInspectionCapability = defineEvmReadCapability<ReceiptInspectionInput, ReceiptInspectionData>({
  capabilityId: "transaction.receipt", contractVersion: "5",
  inputSchema: receiptInspectionInputSchema, dataSchema: ethereumOrdinaryReceiptData,
  failureCodes: receiptActivityFailureCodes, evidence: receiptInspectionEvidence,
  validateIntrinsicData(data, context) {
    ethereumOrdinaryReceiptData.parse(data);
    for (const exclusion of exclusions) context.assertDeclaredScopeExclusion(exclusion);
  },
  validateRequest: validateReceiptRequest,
  validateDataContext(data, context) {
    if (data.status !== "included" || data.block.blockTimestamp > context.evaluatedAt) throw new TypeError("Receipt block is invalid.");
  },
  validateSuccess(data, context) {
    if (data.account.chainId !== context.chainId) throw new TypeError("Receipt belongs to another chain.");
  },
});

export const observedReceiptInspectionCapability = defineEvmReadCapability<ReceiptInspectionInput, ReceiptInspectionData>({
  capabilityId: "transaction.receipt", contractVersion: "6",
  inputSchema: receiptInspectionInputSchema, dataSchema: observedReceiptInspectionDataSchema,
  failureCodes: receiptActivityFailureCodes,
  evidence: {...receiptInspectionEvidence, declaration: declaration(observedReceiptQuantityClaim)},
  validateIntrinsicData(_data, context) {
    for (const exclusion of exclusions) context.assertDeclaredScopeExclusion(exclusion);
  },
  validateRequest: validateReceiptRequest,
  validateDataContext(data, context) {
    if (data.status === "included" && data.block.blockTimestamp > context.evaluatedAt) throw new TypeError("Receipt block is in the future.");
  },
  validateSuccess(data, context) {
    if (data.account.chainId !== context.chainId) throw new TypeError("Receipt belongs to another chain.");
  },
});

const ordinaryReceiptContract = getCapabilityDefinitionSnapshot(receiptInspectionCapability);
const qualifiedReceiptContract = getCapabilityDefinitionSnapshot(qualifiedReceiptInspectionCapability);
const ethereumOrdinaryReceiptContract = getCapabilityDefinitionSnapshot(ethereumOrdinaryReceiptInspectionCapability);
const observedReceiptContract = getCapabilityDefinitionSnapshot(observedReceiptInspectionCapability);
export const observedReceiptVersion = observedReceiptContract.contractVersion;
export function observedReceiptQuantityClaim(data: Parameters<typeof receiptQuantityClaim>[0]): ReturnType<typeof receiptQuantityClaim> {
  return captureCanonicalJson({capabilityId: observedReceiptContract.capabilityId, contractVersion: observedReceiptVersion,
    facts: receiptQuantityClaim(data)});
}
export const receiptInspectionSuccessSchema = z.union([
  createEvmCapabilitySuccessSchema(ordinaryReceiptContract.capabilityId, ordinaryReceiptContract.contractVersion, ordinaryReceiptData),
  createEvmCapabilitySuccessSchema(qualifiedReceiptContract.capabilityId, qualifiedReceiptContract.contractVersion, qualifiedReceiptData),
  createEvmCapabilitySuccessSchema(ethereumOrdinaryReceiptContract.capabilityId, ethereumOrdinaryReceiptContract.contractVersion, ethereumOrdinaryReceiptData),
  createEvmCapabilitySuccessSchema(observedReceiptContract.capabilityId, observedReceiptVersion, observedReceiptInspectionDataSchema),
]);
export type ReceiptInspectionSuccess = CapabilitySuccess<ReceiptInspectionData>;
export function admitReceiptInspection(input: ReceiptInspectionInput, value: unknown): ReceiptInspectionSuccess {
  const snapshot = receiptInspectionSuccessSchema.parse(value);
  if (snapshot.meta.contractVersion === ordinaryReceiptContract.contractVersion) return parseCapabilitySuccess(receiptInspectionCapability, input, snapshot);
  if (snapshot.meta.contractVersion === observedReceiptVersion) return parseCapabilitySuccess(observedReceiptInspectionCapability, input, snapshot);
  if (snapshot.meta.contractVersion === ethereumOrdinaryReceiptContract.contractVersion) {
    return parseCapabilitySuccess(ethereumOrdinaryReceiptInspectionCapability, input, snapshot);
  }
  const result = parseCapabilitySuccess(qualifiedReceiptInspectionCapability, input, snapshot);
  const data = result.data;
  if (data.status !== "included") throw new TypeError("Qualified receipt inclusion is required.");
  const sources = result.evidence.sources;
  const raw = sources.find(source => source.observationId === data.quantityObservationId);
  const unitsSource = sources.find(source => source.observationId === data.unitsObservationId);
  if (!raw || data.tokenUnitReads?.some(read => !unitsSource || read.observedAt < raw.observedAt ||
      read.observedAt > unitsSource.observedAt)) throw new TypeError("Token-unit timing differs from its receipt observations.");
  return result;
}

const sameRecordValue = (a: unknown, b: unknown): boolean => canonicalJsonStringify(captureCanonicalJson(a)) === canonicalJsonStringify(captureCanonicalJson(b));

const finalityUpdateSchema = jsonObject({claim:receiptFinalityClaimSchema, source:createEvmEvidenceSchemaSet().evidenceSource})
  .strict().superRefine(({claim,source}, context) => {
    const {recordDigest, ...sourceRecord} = source;
    if (source.sourceClass !== "chain_rpc" || source.purpose !== "receipt_finality" ||
        !sameRecordValue(source.chainAnchor ?? null, claim.block) ||
        source.observationId !== createEvidenceObservationId(definition,layout,{slot:finalitySlot.slot,
          sourceId:source.reference.sourceId, observedAt:source.observedAt, chainAnchor:claim.block, invocationId:source.invocationId}) ||
        recordDigest !== createEvidenceSourceRecordDigest(definition,layout,finalitySlot.slot,sourceRecord,[
          {role:finalitySlot.roles.value, value:captureCanonicalJson(claim),chainAnchor:claim.block},
        ])) context.addIssue({code:"custom", message:"Finality proof differs from its original observation."});
  });
export type ReceiptFinalityUpdate = z.infer<typeof finalityUpdateSchema>;

const transactionLedgerRecord = jsonObject({
  account: evmAccountIdentitySchema, transactionHash: hash32Schema,
  origin: z.discriminatedUnion("kind", [
    jsonObject({ kind: z.literal("wallet"), reference: reviewedRequestReferenceSchema, walletHashReceivedAt:utcTimestampSchema }).strict(),
    jsonObject({ kind: z.literal("wallet_recovered"), walletHashReceivedAt:utcTimestampSchema.nullable(), recoveredAt:utcTimestampSchema }).strict(),
    jsonObject({ kind: z.literal("user_lookup") }).strict(),
  ]),
  receivedAt: utcTimestampSchema,
  observedTransaction: jsonObject({ sender: evmAddressSchema, nonce: uint256DecimalSchema }).strict().nullable(),
  inspection: receiptInspectionSuccessSchema.nullable(),
  finalityUpdate: finalityUpdateSchema.nullable(),
}).strict();

const validateLedgerRecord = (value: z.infer<typeof transactionLedgerRecord>, context: z.RefinementCtx): void => {
  const reference = value.origin.kind === "wallet" ? value.origin.reference : null;
  if (reference !== null && canonicalJsonStringify(captureCanonicalJson(reference.account)) !== canonicalJsonStringify(captureCanonicalJson(value.account))) {
    context.addIssue({ code: "custom", message: "Stored transaction has another request account." });
  }
  if (value.origin.kind === "wallet_recovered" && (value.observedTransaction?.sender !== value.account.address ||
      (value.origin.walletHashReceivedAt !== null && value.origin.walletHashReceivedAt > value.origin.recoveredAt))) {
    context.addIssue({code:"custom", message:"Wallet recovery requires an observed sender and a valid recovery time."});
  }
  if (value.inspection !== null) {
    const data = value.inspection.data;
    const identity = value.observedTransaction;
    const nonceDiffers = data.status !== "not_found" && identity !== null && identity.nonce !== data.nonce;
    const senderDiffers = data.status === "included" || data.status === "pending" ? identity?.sender !== data.actualSender :
      data.status === "reorged" && "actualSender" in data && identity !== null && identity.sender !== data.actualSender;
    if (nonceDiffers || senderDiffers) {
      context.addIssue({ code: "custom", message: "Stored transaction identity differs from its observed sender and nonce." });
    }
    const inspectedReference = (data.status === "included" || data.status === "pending") && data.requestComparison === "unavailable" ? null : reference;
    try { admitReceiptInspection({ account: value.account, transactionHash: value.transactionHash, reference: inspectedReference }, value.inspection); }
    catch { context.addIssue({ code: "custom", message: "Stored receipt evidence is invalid." }); }
  }
  if (value.finalityUpdate) {
    const data = value.inspection?.data, claim = value.finalityUpdate.claim;
    if (data?.status !== "included" || claim.transactionHash !== data.transactionHash || !sameRecordValue(claim.account,data.account) ||
        !sameRecordValue(claim.block,data.block) || claim.actualRequestCommitment !== data.actualRequestCommitment) {
      context.addIssue({code:"custom",message:"Finality update belongs to another inclusion."});
    } else {
      const embedded = inspectionFinality(value.inspection);
      try {
        if (embedded?.source.invocationId === value.finalityUpdate.source.invocationId ||
            strongerFinality(embedded,value.finalityUpdate) !== value.finalityUpdate) {
          context.addIssue({code:"custom",message:"Separate finality must advance the retained receipt observation."});
        }
      } catch { context.addIssue({code:"custom",message:"Inconsistent finality heads."}); }
    }
  }
  if (utf8ByteLength(canonicalJsonStringify(captureCanonicalJson(value))) > receiptActivityLimits.recordUtf8Bytes) {
    context.addIssue({ code: "custom", message: "Transaction ledger record exceeds its byte boundary." });
  }
};

export const transactionLedgerRecordSchema = transactionLedgerRecord.superRefine(validateLedgerRecord);
export type TransactionLedgerRecord = Omit<z.infer<typeof transactionLedgerRecordSchema>, "inspection"> & { readonly inspection: ReceiptInspectionSuccess | null };

function recordedRequestComparison(record: TransactionLedgerRecord): z.infer<typeof receiptRequestComparisonSchema> {
  const data = record.inspection?.data;
  if (record.origin.kind !== "wallet" || (data?.status !== "included" && data?.status !== "pending")) return "unavailable";
  // A previously admitted unsupported-envelope comparison remains valid. A
  // late reference alone cannot establish a mismatch with an unreadable digest.
  return data.actualRequestCommitment === null ? data.requestComparison
    : compareReceiptRequest(record.origin.reference, data.actualRequestCommitment);
}

export const activityTransactionRecordSchema = transactionLedgerRecord.extend({requestComparison: receiptRequestComparisonSchema})
  .superRefine(({requestComparison, ...record}, context) => {
    validateLedgerRecord(record, context);
    if (context.issues.length === 0 && requestComparison !== recordedRequestComparison(record)) {
      context.addIssue({code:"custom", path:["requestComparison"], message:"Activity request comparison differs from its stored evidence."});
    }
  });
export type ActivityTransactionRecord = TransactionLedgerRecord & Pick<z.infer<typeof activityTransactionRecordSchema>, "requestComparison">;

export const toActivityTransactionRecord = (record: TransactionLedgerRecord): ActivityTransactionRecord =>
  ({...record, requestComparison: recordedRequestComparison(record)});


export const assertLedgerTransition = (previous: TransactionLedgerRecord | null, next: TransactionLedgerRecord): void => {
  if (previous === null) return;
  if (!sameRecordValue(previous.account, next.account) || previous.transactionHash !== next.transactionHash ||
      previous.receivedAt !== next.receivedAt ||
      (previous.origin.kind === "wallet" && !sameRecordValue(previous.origin, next.origin)) ||
      (previous.origin.kind === "wallet_recovered" && next.origin.kind !== "wallet" && !sameRecordValue(previous.origin,next.origin)) ||
      (previous.observedTransaction !== null && !sameRecordValue(previous.observedTransaction, next.observedTransaction))) {
    throw new ReceiptActivityError("source_inconsistent");
  }
};

export const recordReceivedWalletHash = (value: ReceivedWalletTransaction, previous: TransactionLedgerRecord | null): TransactionLedgerRecord => {
  const next = admitLedgerWrite({
    account: value.reference.account, transactionHash: value.transactionHash, origin: previous?.origin.kind === "wallet" ? {...previous.origin, reference:value.reference}
      : {kind:"wallet", reference:value.reference, walletHashReceivedAt:value.receivedAt},
    receivedAt: previous?.receivedAt ?? value.receivedAt, observedTransaction: previous?.observedTransaction ?? null,
    inspection: previous?.inspection ?? null, finalityUpdate: previous?.finalityUpdate ?? null,
  });
  assertLedgerTransition(previous, next);
  return next;
};

function admitLedgerWrite(input: unknown): TransactionLedgerRecord {
  const captured = captureCanonicalJson(input);
  if (utf8ByteLength(canonicalJsonStringify(captured)) > receiptActivityLimits.recordUtf8Bytes) throw new ReceiptActivityError("result_too_large");
  return transactionLedgerRecordSchema.parse(captured);
}

export const inspectionFinality = (inspection: ReceiptInspectionSuccess | null): ReceiptFinalityUpdate | null => {
  const data = inspection?.data;
  if (!inspection || data?.status !== "included" || !data.finalityObservationId) return null;
  const source = inspection.evidence.sources.find(entry => entry.observationId === data.finalityObservationId);
  if (!source) throw new ReceiptActivityError("source_inconsistent");
  return {claim:receiptFinalityClaim(data), source};
};
export const ledgerFinality = (record: TransactionLedgerRecord) => record.finalityUpdate ?? inspectionFinality(record.inspection);

// The inclusion is already pinned by the receipt read. Each other distinct
// height in a competing pair needs its own canonical block observation.
export function finalityHeadsToConfirm(previous: TransactionLedgerRecord | null, next: ReceiptInspectionSuccess) {
  const prior = previous && ledgerFinality(previous);
  const candidate = inspectionFinality(next);
  if (!prior || !candidate || !sameRecordValue(prior.claim.block, candidate.claim.block)) return [];
  if (!sameRecordValue(prior.claim.account, candidate.claim.account) ||
      prior.claim.transactionHash !== candidate.claim.transactionHash ||
      prior.claim.actualRequestCommitment !== candidate.claim.actualRequestCommitment) {
    throw new ReceiptActivityError("source_inconsistent");
  }
  const priorHead = prior.claim.finality.head;
  const nextHead = candidate.claim.finality.head;
  const order = compareCanonicalBlocks(priorHead, nextHead);
  if (order === null) throw new ReceiptActivityError("source_inconsistent");
  if (order === 0) return [];
  return [priorHead, nextHead].filter(head => !sameRecordValue(head, candidate.claim.block));
}

function strongerFinality(a: ReceiptFinalityUpdate | null, b: ReceiptFinalityUpdate | null) {
  if (!a || !b) return a ?? b;
  const first = a.claim.finality, second = b.claim.finality;
  const order = compareCanonicalBlocks(first.head, second.head);
  if (order === null) throw new ReceiptActivityError("source_inconsistent");
  const rank = {included:0, safe:1, finalized:2};
  if (rank[first.status] !== rank[second.status]) return rank[first.status] > rank[second.status] ? a : b;
  return order >= 0 ? a : b;
}

type OriginRecovery = Extract<TransactionLedgerRecord["origin"], {kind:"wallet_recovered"}>;
export type HeldReorgObservation = Extract<ReceiptInspectionData, {status: "reorged"}>;
// Invocation-local reads for contradiction checks. Only the admitted receipt can replace a ledger body.
export interface ReceiptDetailReads {
  readonly units: Map<EvmAddress, ReceiptUnitValue["decimals"]>;
  readonly incompletePostState: Map<EvmAddress, {balance: string; erc20Allowance?: string}>;
}
export interface LedgerInspectionInput {
  readonly account: ReceiptInspectionInput["account"];
  readonly transactionHash: ReceiptInspectionInput["transactionHash"];
  readonly basis: TransactionLedgerRecord | null;
  readonly inspection: ReceiptInspectionSuccess;
  readonly detailReads: ReceiptDetailReads | undefined;
  readonly receivedAt: ReceivedWalletTransaction["receivedAt"];
  readonly recovery: {generation:string; walletHashReceivedAt: OriginRecovery["walletHashReceivedAt"]; reorg: HeldReorgObservation | null} | null;
  readonly confirmedHeads: readonly ReceiptFinalityUpdate["claim"]["block"][];
  readonly headers: BlockIdentities;
  readonly scanRevision?: string;
}
export interface LedgerInspectionCommit {
  readonly record: TransactionLedgerRecord | null;
  readonly revision: string;
  readonly scanChanged: boolean;
  readonly hold: "released" | "retained" | null;
  readonly foreignSender: boolean;
}

function inclusionIdentity(record: TransactionLedgerRecord | null) {
  const data = record?.inspection?.data;
  if (data?.status === "included") return data.block;
  if (data?.status === "reorged") return {reorged:data.canonicalBlock};
  return null;
}

function observeInspectionBlocks(headers: BlockIdentities, data: ReceiptInspectionData | undefined): void {
  if (data?.status === "reorged") headers.observe(data.canonicalBlock);
  if (data?.status === "included") {
    headers.observe(data.block);
    if (data.finality.status !== "unavailable") headers.observe(data.finality.head);
  }
}

export function observeLedgerBlocks(headers: BlockIdentities, record: TransactionLedgerRecord | null): void {
  observeInspectionBlocks(headers, record?.inspection?.data);
  if (record?.finalityUpdate) headers.observe(record.finalityUpdate.claim.finality.head);
}

function observedTokenUnits(data: IncludedReceiptData) {
  const units = new Map<EvmAddress, string>();
  if (data.tokenUnitReads !== undefined) {
    for (const read of data.tokenUnitReads) {
      if (read.status === "observed" && isAdmittedReceiptUnit(read)) units.set(read.asset.address, read.value);
    }
  } else {
    for (const amount of receiptAmountsWithUnits(data)) {
      if (amount.asset.kind === "erc20" && amount.decimals.status === "available") {
        units.set(amount.asset.address, amount.decimals.value);
      }
    }
  }
  return units;
}

type QualifiedLogFacts = ReturnType<typeof qualifiedReceiptLogFacts>;
const positionedLogFacts = (data: IncludedReceiptData) => data.positionedLogs === undefined ? undefined :
  qualifiedReceiptLogFacts(data.positionedLogs, data.actualSender);
const isUsdcAmount = ({asset}: {asset: {kind: "native" | "erc20"; address?: EvmAddress}}) =>
  asset.kind === "erc20" && asset.address === ethereumUsdc.address;
type TokenApproval = Extract<ReturnType<typeof receiptLogFacts>[number], {kind: "erc20_approval"}>;

type ReceiptEventFact = ReturnType<typeof receiptLogFacts>[number];
function includesEventsInOrder(container: readonly ReceiptEventFact[], required: readonly ReceiptEventFact[]): boolean {
  let index = 0;
  for (const event of required) {
    while (index < container.length && !sameRecordValue(event, container[index])) index++;
    if (index === container.length) return false;
    index++;
  }
  return true;
}

function preservesOrdinaryEvents(previous: IncludedReceiptData, next: IncludedReceiptData, firstTransferCoverage: boolean): boolean {
  const priorComplete = previous.eventCoverage === "complete";
  const nextComplete = next.eventCoverage === "complete";
  if (previous.block.chainId !== productChainId && (!priorComplete || !nextComplete)) return true;

  const priorEvents = receiptLogFacts(previous);
  const nextEvents = receiptLogFacts(next);
  const preserves = includesEventsInOrder(nextEvents, priorEvents);
  if ((nextComplete && !preserves) || (priorComplete && !includesEventsInOrder(priorEvents, nextEvents))) {
    throw new ReceiptActivityError("source_inconsistent");
  }
  // The original ordinary receipt counted decoded protocol events but did not assess incomplete token transfers.
  return preserves && (firstTransferCoverage || !priorComplete || nextComplete);
}

function usdcLogFacts(data: IncludedReceiptData, qualified: QualifiedLogFacts | undefined) {
  const movement = data.movements.find(({amount}) => isUsdcAmount(amount));
  const quantity = movement ? BigInt(movement.amount.raw) : 0n;
  const approvals = receiptLogFacts(data).filter((event): event is TokenApproval =>
    event.kind === "erc20_approval" && isUsdcAmount(event.amount) && event.owner === data.actualSender);
  return {
    net: movement?.direction === "sent" ? -quantity : quantity,
    approvals,
    transfersComplete: qualified ? !qualified.incompleteTransferAssets.has(ethereumUsdc.address) : data.usdcLogCoverage?.transfers === true,
    approvalsComplete: qualified ? qualified.erc20ApprovalCoverage : data.usdcLogCoverage?.approvals === true,
  };
}

function preservesUsdcLogs(previous: ReturnType<typeof usdcLogFacts>, next: ReturnType<typeof usdcLogFacts>,
  hasPositionedReceipts: boolean): boolean {
  const sameNet = previous.net === next.net;
  const preservesApprovals = includesEventsInOrder(next.approvals, previous.approvals);
  if ((previous.transfersComplete && next.transfersComplete && !sameNet) ||
      (next.approvalsComplete && !preservesApprovals) ||
      (previous.approvalsComplete && !includesEventsInOrder(previous.approvals, next.approvals))) {
    throw new ReceiptActivityError("source_inconsistent");
  }
  // With two positioned receipts, the log comparison owns preservation.
  const preservesNet = hasPositionedReceipts || sameNet || (!previous.transfersComplete && previous.net === 0n);
  return preservesNet && preservesApprovals && (!previous.transfersComplete || next.transfersComplete) &&
    (!previous.approvalsComplete || next.approvalsComplete);
}

function preservesReceiptLogs(previous: IncludedReceiptData, next: IncludedReceiptData,
  priorLogs: QualifiedLogFacts | undefined, currentLogs: QualifiedLogFacts | undefined): boolean {
  if (!priorLogs || !currentLogs) {
    const ordinary = priorLogs ? next : previous;
    const qualified = priorLogs ? previous : next;
    const facts = priorLogs ?? currentLogs!;

    // An ordinary inspection reports decoded ERC-20 facts, without positions
    // or coverage for undecoded logs. Missing protocol events cannot conflict.
    const movements = new Map(facts.movements.map(entry => [entry.amount.asset.address, entry]));
    let preservesOrdinary = true;
    for (const movement of ordinary.movements) {
      if (isUsdcAmount(movement.amount)) continue;
      if (movement.amount.asset.kind !== "erc20") throw new ReceiptActivityError("source_inconsistent");
      const token = movement.amount.asset.address;
      const observed = movements.get(token);
      if (observed?.direction === movement.direction && observed.amount.raw === movement.amount.raw) continue;
      if (!facts.incompleteTransferAssets.has(token) && (observed || qualified.eventCoverage === "complete")) {
        throw new ReceiptActivityError("source_inconsistent");
      }
      preservesOrdinary = false;
    }

    const approvals = facts.events.filter((event): event is TokenApproval => event.kind === "erc20_approval" && !isUsdcAmount(event.amount));
    const ordinaryApprovals = receiptLogFacts(ordinary).filter((event): event is TokenApproval =>
      event.kind === "erc20_approval" && !isUsdcAmount(event.amount));
    const preservesApprovals = includesEventsInOrder(approvals, ordinaryApprovals);
    if (!preservesApprovals && qualified.eventCoverage === "complete") throw new ReceiptActivityError("source_inconsistent");
    return previous === ordinary && preservesOrdinary && preservesApprovals;
  }
  const priorPositions = new Map(priorLogs.relevantLogs.map(log => [log.logIndex, log]));
  const currentPositions = new Map(currentLogs.relevantLogs.map(log => [log.logIndex, log]));
  let preservesLogs = true;
  for (const log of priorLogs.confirmedLogs) {
    const current = currentPositions.get(log.logIndex);
    if (current ? !sameRecordValue(log, current) : next.eventCoverage === "complete") {
      throw new ReceiptActivityError("source_inconsistent");
    }
    if (!current) preservesLogs = false;
  }
  if (previous.eventCoverage === "complete" && currentLogs.confirmedLogs.some(log =>
    !sameRecordValue(log, priorPositions.get(log.logIndex) ?? null))) throw new ReceiptActivityError("source_inconsistent");

  // Per-event coverage determines whether the new receipt is weaker. Only a
  // complete receipt can contradict another lookup by omitting a known position.
  const preservesCoverage = (previous.eventCoverage !== "complete" || next.eventCoverage === "complete") &&
    (!priorLogs.swapCoverage || currentLogs.swapCoverage) &&
    (!priorLogs.erc20ApprovalCoverage || currentLogs.erc20ApprovalCoverage) &&
    (!priorLogs.permit2ApprovalCoverage || currentLogs.permit2ApprovalCoverage) &&
    [...currentLogs.incompleteTransferAssets].every(asset =>
      !priorLogs.transferAssets.has(asset) || priorLogs.incompleteTransferAssets.has(asset));

  return preservesLogs && preservesCoverage;
}

function preservesReceiptDetails(previous: IncludedReceiptData, next: IncludedReceiptData, reads?: ReceiptDetailReads): boolean {
  const currentUnits = observedTokenUnits(next);
  let preservesUnits = true;
  for (const [token, decimals] of observedTokenUnits(previous)) {
    const current = currentUnits.get(token);
    const read = reads?.units.get(token);
    const observed = current ?? (read?.status === "available" ? read.value : undefined);
    if (observed !== undefined && observed !== decimals) throw new ReceiptActivityError("source_inconsistent");
    if (current === undefined) preservesUnits = false;
  }

  const currentPostState = new Map(receiptPostStateClaim(next).postState.map(entry => [entry.token, entry]));
  let preservesPostState = true;
  for (const entry of receiptPostStateClaim(previous).postState) {
    if (entry.status !== "observed") continue;
    const current = currentPostState.get(entry.token);
    if (current?.status === "observed") {
      if (!sameRecordValue(entry, current)) throw new ReceiptActivityError("source_inconsistent");
    } else {
      preservesPostState = false;
      const partial = reads?.incompletePostState.get(entry.token);
      if (partial && (partial.balance !== entry.balance.raw ||
          (partial.erc20Allowance !== undefined && partial.erc20Allowance !== entry.erc20Allowance.raw))) {
        throw new ReceiptActivityError("source_inconsistent");
      }
    }
  }

  return preservesUnits && preservesPostState;
}

function shouldReplaceIncludedReceipt(previous: IncludedReceiptData, next: IncludedReceiptData,
  firstTransferCoverage: boolean, coverageTransition: boolean, preservesDetails: boolean): boolean {
  const ordinaryPair = previous.positionedLogs === undefined && next.positionedLogs === undefined;
  const selectByDetails = !ordinaryPair || coverageTransition;
  const compareUsdc = next.block.chainId === ethereumMainnetId && next.execution === "success";
  const receiptFacts = (receipt: IncludedReceiptData) => {
    if (!ordinaryPair) return receiptIdentityFacts(receipt);
    const facts = receiptExecutionFacts(receipt);
    return compareUsdc ? {...facts, movements: facts.movements.filter(({amount}) => !isUsdcAmount(amount))} : facts;
  };
  if (!sameRecordValue(receiptFacts(previous), receiptFacts(next)) ||
      (selectByDetails && previous.conditions && next.conditions && !sameRecordValue(previous.conditions, next.conditions)) ||
      (previous.nativeSwap?.transfers && next.nativeSwap?.transfers && !sameRecordValue(previous.nativeSwap.transfers, next.nativeSwap.transfers))) {
    throw new ReceiptActivityError("source_inconsistent");
  }

  const priorLogs = positionedLogFacts(previous), currentLogs = positionedLogFacts(next);
  const preservesUsdc = !compareUsdc || preservesUsdcLogs(usdcLogFacts(previous, priorLogs), usdcLogFacts(next, currentLogs),
    priorLogs !== undefined && currentLogs !== undefined);
  const preservesLogs = ordinaryPair ? preservesOrdinaryEvents(previous, next, firstTransferCoverage) :
    preservesReceiptLogs(previous, next, priorLogs, currentLogs);
  if (!preservesLogs || !preservesUsdc ||
      (previous.requestComparison !== "unavailable" && next.requestComparison === "unavailable")) return false;
  if (selectByDetails && ((previous.nativeSwap?.transfers && !next.nativeSwap?.transfers) ||
      (previous.conditions && !next.conditions))) return false;
  if ((!ordinaryPair || previous.nativeSwap?.transfers) &&
      previous.effectComparison === "mismatched" && next.effectComparison !== "mismatched") return false;

  // Missing ancillary details cannot undo a coverage correction or a newly proved mismatch.
  if (firstTransferCoverage && previous.eventCoverage === "complete" && next.eventCoverage !== "complete") return true;
  if (coverageTransition && previous.effectComparison !== "mismatched" && next.effectComparison === "mismatched") return true;

  if (previous.effectComparison !== "unavailable" && next.effectComparison === "unavailable") return false;
  if (ordinaryPair && previous.metadataComplete && !next.metadataComplete && next.effectComparison !== "mismatched") return false;
  if (!selectByDetails || preservesDetails) return true;

  // A late original reference can establish a mismatch from this lookup's own
  // evidence even when the lookup could not repeat ancillary observations.
  return previous.requestComparison === "unavailable" && previous.effectComparison === "unavailable" &&
    next.requestComparison === "matched" && next.effectComparison === "mismatched";
}

export const recordReceiptInspection = (stored: TransactionLedgerRecord | null, input: LedgerInspectionInput,
  matchedHold: LedgerInspectionInput["recovery"], clock: {now(): OriginRecovery["recoveredAt"]},
  priorReorg: HeldReorgObservation | null): Pick<LedgerInspectionCommit, "record" | "foreignSender"> => {
  const next = input.inspection, data = next.data;
  const previous = stored && sameEvmAccountIdentity(stored.account, input.account) ? stored : null;
  const old = previous?.inspection?.data;

  observeLedgerBlocks(input.headers, stored);
  if (priorReorg) input.headers.observe(priorReorg.canonicalBlock);
  observeInspectionBlocks(input.headers, data);

  // Observed sender and nonce belong to the chain/hash, regardless of which account recorded it.
  if (data.status !== "not_found") {
    const sender = data.actualSender;
    if (sender === undefined) throw new ReceiptActivityError("source_inconsistent");
    const identity = stored?.observedTransaction;
    const priorData = stored?.inspection?.data;
    const priorNonce = priorData && priorData.status !== "not_found" ? priorData.nonce : identity?.nonce;
    const priorSender = priorData?.status === "reorged" ? priorData.actualSender ?? identity?.sender : identity?.sender;
    if ((priorSender !== undefined && priorSender !== sender) || (priorNonce !== undefined && priorNonce !== data.nonce) ||
        (priorReorg && (priorReorg.actualSender !== sender || priorReorg.nonce !== data.nonce))) {
      throw new ReceiptActivityError("source_inconsistent");
    }
    if (sender !== input.account.address && (previous?.origin.kind !== "wallet" || matchedHold)) {
      return {record:previous, foreignSender:true};
    }
  }
  if (!previous && (data.status === "not_found" || (input.scanRevision !== undefined && data.status === "reorged"))) {
    return {record:null, foreignSender:false};
  }
  if (stored && !previous) throw new ReceiptActivityError("state_conflict");
  let body = next;
  let finalityUpdate: ReceiptFinalityUpdate | null = null;
  if (previous?.inspection && old?.status === "included" && (data.status === "pending" || data.status === "not_found")) {
    body = previous.inspection;
    finalityUpdate = previous.finalityUpdate;
  } else if (previous?.inspection && old?.status === "included" && data.status === "included" && old.block.blockHash === data.block.blockHash) {
    const priorVersion = previous.inspection.meta.contractVersion, nextVersion = next.meta.contractVersion;
    const firstTransferCoverage = priorVersion === ordinaryReceiptContract.contractVersion && nextVersion === observedReceiptVersion;
    const basis = input.basis?.inspection;
    const start = basis?.data;
    const sameStartingInclusion = start?.status === "included" && start.block.blockHash === data.block.blockHash;
    const coverageTransition = firstTransferCoverage || (nextVersion === observedReceiptVersion &&
      sameStartingInclusion && basis?.meta.contractVersion === ordinaryReceiptContract.contractVersion);
    if (sameStartingInclusion && !sameRecordValue(start, old)) {
      if (compareCanonicalBlocks(start.block, data.block) !== 0) throw new ReceiptActivityError("source_inconsistent");
      // A missing value in the current read cannot hide a conflict between the two stored receipts.
      preservesReceiptDetails(start, old);
      preservesReceiptDetails(start, data, input.detailReads);
    }
    const preservesDetails = preservesReceiptDetails(old, data, input.detailReads);
    if (!shouldReplaceIncludedReceipt(old, data, firstTransferCoverage, coverageTransition, preservesDetails)) body = previous.inspection;
    const requiredHeads = finalityHeadsToConfirm(previous, next);
    if (requiredHeads.some(head => !input.confirmedHeads.some(confirmed => sameRecordValue(confirmed, head)))) throw new ReceiptActivityError("state_conflict");
    const own = inspectionFinality(body);
    const best = strongerFinality(own, strongerFinality(ledgerFinality(previous),inspectionFinality(next)));
    if (best && best.source.observationId !== own?.source.observationId) finalityUpdate = best;
  } else if ((data.status === "included" || data.status === "reorged") &&
      !sameRecordValue(inclusionIdentity(input.basis),inclusionIdentity(previous))) {
    // A different inclusion was committed while the RPC was in flight.
    throw new ReceiptActivityError("state_conflict");
  } else if (old?.status === "included" && data.status === "reorged" &&
      (old.block.blockNumber !== data.canonicalBlock.blockNumber || old.block.blockHash === data.canonicalBlock.blockHash)) {
    throw new ReceiptActivityError("state_conflict");
  } else if (previous?.inspection && old?.status === "reorged" && (data.status === "not_found" || data.status === "pending")) {
    body = previous.inspection;
  }
  const origin = previous && previous.origin.kind !== "user_lookup" ? previous.origin :
    matchedHold ? {kind:"wallet_recovered", walletHashReceivedAt:matchedHold.walletHashReceivedAt, recoveredAt:clock.now()} :
      {kind:"user_lookup"};
  const record = admitLedgerWrite({account:input.account, transactionHash:input.transactionHash, origin,
    receivedAt:previous?.receivedAt ?? input.receivedAt, inspection:body, finalityUpdate,
    observedTransaction:data.status === "included" || data.status === "pending" ? {sender:data.actualSender, nonce:data.nonce} : previous?.observedTransaction ?? null});
  return {record, foreignSender:false};
};
export interface TransactionLedgerStore {
  read(account: z.infer<typeof evmAccountIdentitySchema>, hash: z.infer<typeof hash32Schema>): TransactionLedgerRecord | null;
  list(account: z.infer<typeof evmAccountIdentitySchema>, cursor: z.infer<typeof hash32Schema> | null, limit: number): readonly TransactionLedgerRecord[];
  revision(account: z.infer<typeof evmAccountIdentitySchema>): string;
  // Indexed candidates only; canonical rows are admitted before returning them.
  listReconciliation(account: z.infer<typeof evmAccountIdentitySchema>, cursor: z.infer<typeof hash32Schema> | null,
    limit: number): readonly TransactionLedgerRecord[];
  readSendHold(account: TransactionLedgerRecord["account"]): string | null;
  acquireSendHold(account: TransactionLedgerRecord["account"], expectedRevision: string): string;
  releaseSendHold(account: TransactionLedgerRecord["account"], generation: string): void;
  commitInspection(input: LedgerInspectionInput, clock: {now(): ReceivedWalletTransaction["receivedAt"]}): LedgerInspectionCommit;
  write(value: TransactionLedgerRecord, expectedRevision?: string, releaseGeneration?: string): string;
}
