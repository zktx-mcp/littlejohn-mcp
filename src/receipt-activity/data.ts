import {ethereumV4Execution} from "../protocols/uniswap-v4/deployment.js";
import {ethereumMainnetId, ethereumUsdc, productChainId} from "../registry/client.js";
import { z } from "zod";
import {canonicalAmountSchema, erc20AssetIdentitySchema, uint256DecimalSchema, type CanonicalAmount} from "../evm/amounts.js";
import {chainAnchorSchema} from "../evm/primitives.js";
import {compareCanonicalBlocks} from "../chain/block-order.js";
import {evmAccountIdentitySchema, evmAddressSchema, sameEvmAccountIdentity, type EvmAddress} from "../evm/identities.js";
import { hash32Schema, jsonObject, observationIdSchema, utcTimestampSchema, canonicalJsonStringify, captureCanonicalJson, isStrictlyOrderedUnique } from "../core/client.js";
import { readCapabilityLimits } from "../evm/read-limits.js";
import { isEthereumV4Approval, uniswapV4ExpectedEffectSchema } from "../protocols/uniswap-v4/effects.js";
import { nativeAssetUnitFor } from "../registry/native-asset.js";
import { reviewedRequestReferenceSchema } from "../review/request-reference.js";
import { evaluateReceiptEffects, usesQualifiedEthereumReceipt, usesObservedSwapOrApproval } from "./verification.js";
import {isAdmittedReceiptUnit, qualifiedReceiptLogFacts, qualifiedReceiptLogsSchema, qualifiedReceiptUnitReadsSchema, usdcLogCoverageSchema} from "./qualified-observations.js";

import {ethereumEthUsdcPool} from "../protocols/uniswap-v4/client.js";
import {nativeV4Currency} from "../protocols/uniswap-v4/identity.js";
import {nativeSwapReceiptSchema, poolSwapDeltaSchema} from "./native-swap.js";

const subject = { account: evmAccountIdentitySchema, transactionHash: hash32Schema };
export const receiptRequestComparisonSchema = z.enum(["matched", "mismatched", "unavailable"]);
export const compareReceiptRequest = (reference: z.infer<typeof reviewedRequestReferenceSchema> | null,
  actual: z.infer<typeof hash32Schema> | null): z.infer<typeof receiptRequestComparisonSchema> => {
  if (reference === null) return "unavailable";
  return actual === reference.walletRequestCommitment ? "matched" : "mismatched";
};
const rawReceiptAmount = jsonObject({asset:erc20AssetIdentitySchema, raw:uint256DecimalSchema, quantityObservationId:observationIdSchema}).strict();
const receiptAmount = z.union([canonicalAmountSchema, rawReceiptAmount]);
export type ReceiptAmount = z.infer<typeof receiptAmount>;
const movement = jsonObject({ direction: z.enum(["sent", "received"]), amount: receiptAmount }).strict();
const receiptEventSchema = z.discriminatedUnion("kind", [
  jsonObject({ kind: z.literal("swap"), poolId: hash32Schema, sender: evmAddressSchema, poolDelta: poolSwapDeltaSchema.optional() }).strict(),
  jsonObject({ kind: z.literal("erc20_approval"), owner: evmAddressSchema, spender: evmAddressSchema, amount: receiptAmount }).strict(),
  jsonObject({ kind: z.literal("permit2_approval"), owner: evmAddressSchema, spender: evmAddressSchema, amount: receiptAmount, expiration: uint256DecimalSchema }).strict(),
]);
const observedFinality = jsonObject({status: z.enum(["included", "safe", "finalized"]), head: chainAnchorSchema}).strict();
export const receiptFinalityClaimSchema = jsonObject({
  ...subject, block: chainAnchorSchema, actualRequestCommitment: hash32Schema.nullable(), finality: observedFinality,
}).strict().superRefine(({account, block, finality: {status, head}}, context) => {
  const order = compareCanonicalBlocks(head, block);
  if (account.chainId !== block.chainId || order === null || (status === "included" ? order >= 0 : order < 0)) {
    context.addIssue({code:"custom", message:"Finality head does not support the transaction inclusion."});
  }
});
export const receiptFinalityClaim = (data: Pick<IncludedReceiptData, "account" | "transactionHash" | "block" | "actualRequestCommitment" | "finality">) =>
  receiptFinalityClaimSchema.parse({account:data.account, transactionHash:data.transactionHash, block:data.block,
    actualRequestCommitment:data.actualRequestCommitment, finality:data.finality});
const finality = z.union([
  observedFinality,
  jsonObject({ status: z.literal("unavailable") }).strict(),
]);

const inclusion = jsonObject({
  ...subject, status: z.literal("included"), actualSender: evmAddressSchema,
  nonce: uint256DecimalSchema, block: chainAnchorSchema, execution: z.enum(["success", "reverted"]),
  requestComparison: receiptRequestComparisonSchema, effectComparison: z.enum(["matched", "mismatched", "unavailable", "not_executed"]),
  actualRequestCommitment: hash32Schema.nullable(),
  conditions: uniswapV4ExpectedEffectSchema.nullable(),
  nativeSwap: nativeSwapReceiptSchema.optional(),
  nativeTransferObservationId: observationIdSchema.optional(),
  events: z.array(receiptEventSchema).max(readCapabilityLimits.transactionReceiptLogs),
  positionedLogs: qualifiedReceiptLogsSchema.optional(),
  tokenUnitReads: qualifiedReceiptUnitReadsSchema.optional(),
  usdcLogCoverage: usdcLogCoverageSchema.optional(),
  eventCoverage: z.enum(["complete", "unavailable"]),
  movements: z.array(movement).max(readCapabilityLimits.transactionReceiptLogs),
  additionalTokenEffects: z.boolean(),
  metadataComplete: z.boolean(),
  fees: jsonObject({ payer: evmAddressSchema, amount: canonicalAmountSchema,
    gasUsed: uint256DecimalSchema, effectiveGasPrice: uint256DecimalSchema }).strict(),
  postState: z.array(z.discriminatedUnion("status", [jsonObject({ status: z.literal("observed"), token: evmAddressSchema,
    balance: receiptAmount, erc20Allowance: receiptAmount,
    permit2Allowance: receiptAmount, permit2Expiration: uint256DecimalSchema,
  }).strict(), jsonObject({ status: z.literal("unavailable"), token: evmAddressSchema }).strict()])).max(2),
  finality,
  finalityObservationId: observationIdSchema.nullable(),
  quantityObservationId: observationIdSchema,
  unitsObservationId: observationIdSchema.nullable(),
  nativeUnitsObservationId: observationIdSchema,
}).strict();
export type IncludedReceiptData = z.infer<typeof inclusion>;
const notFound = jsonObject({ ...subject, status: z.literal("not_found") }).strict();
const pending = jsonObject({ ...subject, status: z.literal("pending"), nonce: uint256DecimalSchema,
  actualSender: evmAddressSchema, actualRequestCommitment: hash32Schema.nullable(), requestComparison: receiptRequestComparisonSchema }).strict();
const reorged = jsonObject({ ...subject, status: z.literal("reorged"), nonce: uint256DecimalSchema, canonicalBlock: chainAnchorSchema }).strict();
export type ReceiptInspectionData = IncludedReceiptData | z.infer<typeof notFound | typeof pending> |
  (z.infer<typeof reorged> & {actualSender?: EvmAddress});

function validateReceiptInspectionData(value: ReceiptInspectionData, context: z.RefinementCtx,
  proof: "complete_logs" | "decoded_events" = "complete_logs") {
  if (context.issues.length > 0 || value.status !== "included") return;
  const invalid = () => context.addIssue({ code: "custom", message: "Receipt accounting or its source binding is inconsistent." });
  if (value.block.chainId !== value.account.chainId || value.fees.payer !== value.actualSender ||
      value.fees.amount.asset.kind !== "native" || value.fees.amount.asset.chainId !== value.account.chainId ||
      value.fees.amount.quantityObservationId !== value.quantityObservationId ||
      value.fees.amount.decimals.status !== "available" ||
      value.fees.amount.decimals.value !== nativeAssetUnitFor(value.block.chainId)?.decimals ||
      value.fees.amount.decimals.observationId !== value.nativeUnitsObservationId ||
      !uint256DecimalSchema.safeParse(value.fees.amount.raw).success ||
      BigInt(value.fees.amount.raw) !== BigInt(value.fees.gasUsed) * BigInt(value.fees.effectiveGasPrice)) invalid();
  const native = value.nativeSwap;
  if ((value.nativeTransferObservationId !== undefined) !== (native?.transfers != null)) invalid();
  if (native) {
    const swap = value.conditions;
    if (value.block.chainId !== ethereumMainnetId || swap?.kind !== "swap" ||
        swap.poolId !== ethereumEthUsdcPool.poolId ||
        (native.terms.kind === "pool_refund" && (swap.router !== ethereumV4Execution.router || swap.basis !== "received" ||
          swap.input.relation !== "at_most" || swap.output.relation !== "equal" ||
          native.value !== swap.input.amount || native.terms.refundRecipient !== swap.payer)) ||
        (native.terms.kind !== "payout"
          ? swap.tokenIn !== nativeV4Currency || swap.tokenOut !== ethereumUsdc.address
          : swap.tokenOut !== nativeV4Currency || swap.tokenIn !== ethereumUsdc.address) ||
        (native.transfers && (native.transfers.transactionHash !== value.transactionHash ||
          canonicalJsonStringify(captureCanonicalJson(native.transfers.block)) !== canonicalJsonStringify(captureCanonicalJson(value.block))))) invalid();
  }
  if (!native && value.events.some(event => event.kind === "swap" && event.poolDelta !== undefined)) invalid();
  if (!native && value.block.chainId !== productChainId) {
    const admittedApproval = value.block.chainId === ethereumMainnetId && isEthereumV4Approval(value.conditions);
    if (!admittedApproval && (value.conditions !== null || value.events.some(event => event.kind !== "erc20_approval") ||
        value.postState.length !== 0)) invalid();
  }
  const tokens = value.conditions === null ? [] : value.conditions.kind === "swap"
    ? [value.conditions.tokenIn, value.conditions.tokenOut].filter(token => token !== nativeV4Currency) : [value.conditions.token];
  const qualified = usesQualifiedEthereumReceipt(value);
  if (value.usdcLogCoverage !== undefined && (qualified || value.block.chainId !== ethereumMainnetId || value.execution !== "success")) invalid();
  if (qualified) {
    if (value.positionedLogs === undefined || value.tokenUnitReads === undefined ||
        (value.unitsObservationId === null) !== (value.tokenUnitReads.length === 0) ||
        value.tokenUnitReads.some(read => read.asset.chainId !== value.block.chainId)) {
      invalid();
      return;
    }
    const facts = qualifiedReceiptLogFacts(value.positionedLogs, value.actualSender);
    const same = (a: unknown, b: unknown) =>
      canonicalJsonStringify(captureCanonicalJson(a)) === canonicalJsonStringify(captureCanonicalJson(b));
    if (!same(facts.relevantLogs, value.positionedLogs) || !same(facts.events, receiptLogFacts(value)) ||
        !same(facts.movements, receiptExecutionFacts(value).movements) || facts.eventCoverage !== value.eventCoverage) invalid();
  } else if (value.positionedLogs !== undefined || value.tokenUnitReads !== undefined) invalid();
  const postStateObservationId = qualified ? receiptPostStateObservationId(value) : value.quantityObservationId;
  if (qualified && postStateObservationId === value.quantityObservationId) invalid();
  const logAmounts = [...value.movements.map(entry => entry.amount),
    ...value.events.flatMap(entry => entry.kind === "swap" ? [] : [entry.amount])];
  const postStateAmounts = value.postState.flatMap(entry => entry.status === "observed" ? [entry.balance, entry.erc20Allowance, entry.permit2Allowance] : []);
  const checkAmount = (amount: ReceiptAmount, quantityId: IncludedReceiptData["quantityObservationId"] | undefined) => {
    if (amount.asset.kind !== "erc20" || amount.asset.chainId !== value.account.chainId ||
        !uint256DecimalSchema.safeParse(amount.raw).success ||
        amount.quantityObservationId !== quantityId) {
      invalid();
      return;
    }
    if (qualified) {
      const token = amount.asset.address;
      const read = value.tokenUnitReads?.find(entry => entry.asset.address === token);
      if (read?.status === "observed" && isAdmittedReceiptUnit(read)) {
        if (!("decimals" in amount) || amount.decimals.status !== "available" ||
            amount.decimals.value !== read.value || amount.decimals.observationId !== value.unitsObservationId) invalid();
      } else if ("decimals" in amount) invalid();
      return;
    }
    if (!("decimals" in amount)) {
      invalid();
      return;
    }
    if (amount.decimals.status === "available" && amount.decimals.observationId !== value.unitsObservationId) invalid();
    if (amount.decimals.status === "not_observed" && (value.metadataComplete || amount.decimals.scopeExclusionId !== "receipt_token_units_not_observed")) invalid();
    if (amount.decimals.status === "unavailable" && (amount.decimals.reason !== "missing" || amount.decimals.observationIds.length !== 1 || amount.decimals.observationIds[0] !== value.unitsObservationId)) invalid();
  };
  for (const amount of logAmounts) checkAmount(amount, value.quantityObservationId);
  for (const amount of postStateAmounts) checkAmount(amount, postStateObservationId);
  if (!isStrictlyOrderedUnique(value.movements.map((entry) => canonicalJsonStringify(captureCanonicalJson(entry.amount.asset)))) ||
      value.movements.some((entry) => entry.amount.raw === "0")) invalid();
  if (value.metadataComplete && (value.postState.length !== tokens.length || value.postState.some((entry, index) => entry.token !== tokens[index]))) invalid();
  for (const entry of value.postState) if (entry.status === "observed") {
    if ([entry.balance, entry.erc20Allowance, entry.permit2Allowance].some((amount) => amount.asset.kind !== "erc20" || amount.asset.address !== entry.token)) invalid();
  }
  const verification = evaluateReceiptEffects(value, proof);
  if (value.effectComparison !== verification.comparison || value.additionalTokenEffects !== verification.additionalTokenEffects) invalid();
  if (value.execution === "reverted" ? value.effectComparison !== "not_executed" || value.movements.length !== 0 :
    value.effectComparison === "not_executed") invalid();
  if (value.effectComparison === "matched" && (value.requestComparison !== "matched" || value.conditions === null ||
      value.actualSender !== value.account.address || value.additionalTokenEffects || value.fees.amount.decimals.status !== "available")) invalid();
  if (!qualified && value.effectComparison === "matched" && (!value.metadataComplete || value.postState.some((entry) => entry.status !== "observed") ||
      value.movements.some((entry) => !("decimals" in entry.amount) || entry.amount.decimals.status !== "available"))) invalid();
  if ((value.finality.status === "unavailable") !== (value.finalityObservationId === null)) invalid();
  if (value.finality.status !== "unavailable" && !receiptFinalityClaimSchema.safeParse({
    account:value.account, transactionHash:value.transactionHash, block:value.block,
    actualRequestCommitment:value.actualRequestCommitment, finality:value.finality,
  }).success) invalid();
  if (value.conditions?.kind === "swap" && value.conditions.payer !== value.actualSender) invalid();
}

const inclusionWithoutUsdcCoverage = inclusion.omit({usdcLogCoverage:true});
export const unscopedReceiptInspectionDataSchema = z.discriminatedUnion("status", [
  notFound, pending, reorged, inclusionWithoutUsdcCoverage,
]).superRefine(validateReceiptInspectionData);
export const qualifiedReceiptInspectionDataSchema = inclusionWithoutUsdcCoverage.superRefine(validateReceiptInspectionData);
export const ethereumOrdinaryReceiptInspectionDataSchema = inclusion.extend({execution:z.literal("success"),
  usdcLogCoverage:usdcLogCoverageSchema}).superRefine(validateReceiptInspectionData);
export const observedReceiptInspectionDataSchema = z.discriminatedUnion("status", [
  reorged.extend({actualSender: evmAddressSchema}),
  inclusionWithoutUsdcCoverage.extend({execution: z.literal("success"), conditions: uniswapV4ExpectedEffectSchema}),
]).superRefine((value, context) => {
  if (value.status === "reorged") {
    if (value.canonicalBlock.chainId !== value.account.chainId) {
      context.addIssue({code:"custom", message:"The replacement block belongs to another chain."});
    }
  } else {
    if (!usesObservedSwapOrApproval(value)) context.addIssue({code:"custom", message:"A supported Robinhood action is required."});
    validateReceiptInspectionData(value, context, "decoded_events");
  }
});

export const receiptInspectionInputSchema = jsonObject({
  ...subject,
  reference: reviewedRequestReferenceSchema.nullable(),
}).strict().superRefine((value, context) => {
  if (value.reference !== null && !sameEvmAccountIdentity(value.account, value.reference.account)) {
    context.addIssue({ code: "custom", message: "Receipt lookup account differs from its original request." });
  }
});
export type ReceiptInspectionInput = z.infer<typeof receiptInspectionInputSchema>;

type Included = Extract<ReceiptInspectionData, { status: "included" }>;
type RawAmount = Pick<CanonicalAmount, "asset" | "raw">;
export type RawReceiptFacts = Omit<Included, "effectComparison" | "finalityObservationId" | "quantityObservationId" | "unitsObservationId" | "nativeUnitsObservationId" | "nativeTransferObservationId" | "movements" | "fees" | "postState" | "events"> & {
  readonly movements: readonly { direction: "sent" | "received"; amount: RawAmount }[];
  readonly fees: Omit<Included["fees"], "amount"> & { readonly amount: RawAmount };
  readonly events: readonly ({ kind: "swap"; poolId: Included["transactionHash"]; sender: Included["actualSender"]; poolDelta?: z.infer<typeof poolSwapDeltaSchema> } |
    { kind: "erc20_approval"; owner: Included["actualSender"]; spender: Included["actualSender"]; amount: RawAmount } |
    { kind: "permit2_approval"; owner: Included["actualSender"]; spender: Included["actualSender"]; amount: RawAmount; expiration: string })[];
  readonly postState: readonly ({ status: "observed"; token: Included["postState"][number]["token"]; balance: RawAmount; erc20Allowance: RawAmount; permit2Allowance: RawAmount; permit2Expiration: string } | { status: "unavailable"; token: Included["postState"][number]["token"] })[];
};

const rawAmount = (value: RawAmount) => ({asset:value.asset, raw:value.raw});
export const receiptIdentityFacts = (data: Included | RawReceiptFacts) => ({
  account:data.account, transactionHash:data.transactionHash, actualSender:data.actualSender,
  nonce:data.nonce, block:data.block, execution:data.execution, actualRequestCommitment:data.actualRequestCommitment,
  fees:{payer:data.fees.payer,amount:rawAmount(data.fees.amount),gasUsed:data.fees.gasUsed,effectiveGasPrice:data.fees.effectiveGasPrice},
});
export const receiptExecutionFacts = (data: Included | RawReceiptFacts) => ({
  ...receiptIdentityFacts(data),
  movements:data.movements.map(entry=>({direction:entry.direction,amount:rawAmount(entry.amount)})),
});
export const receiptLogFacts = (data: Included | RawReceiptFacts) =>
  data.events.map(entry=>entry.kind === "swap" ? entry : {...entry,amount:rawAmount(entry.amount)});

export const receiptPostStateClaim = (data: Included | RawReceiptFacts) => ({
  metadataComplete: data.metadataComplete,
  postState: data.postState.map(entry => entry.status === "unavailable" ? entry : ({
    status: entry.status, token: entry.token, balance: rawAmount(entry.balance),
    erc20Allowance: rawAmount(entry.erc20Allowance), permit2Allowance: rawAmount(entry.permit2Allowance),
    permit2Expiration: entry.permit2Expiration,
  })),
});

export function receiptPostStateObservationId(data: Included) {
  return data.postState.find(entry => entry.status === "observed")?.balance.quantityObservationId;
}

export const receiptQuantityClaim = (data: ReceiptInspectionData | RawReceiptFacts) => {
  if (data.status === "pending") { const { requestComparison: _comparison, ...facts } = data; return captureCanonicalJson(facts); }
  if (data.status !== "included") return captureCanonicalJson(data);
  return captureCanonicalJson({
    ...receiptExecutionFacts(data),
    ...(data.nativeSwap && {nativePayment: {value: data.nativeSwap.value, terms: data.nativeSwap.terms}}),
    conditions: data.conditions, eventCoverage: data.eventCoverage, events:receiptLogFacts(data),
    ...(data.usdcLogCoverage === undefined ? {} : {usdcLogCoverage: data.usdcLogCoverage}),
    ...(data.positionedLogs === undefined ? receiptPostStateClaim(data) : {positionedLogs: data.positionedLogs}),
  });
};
export type ReceiptUnitValue = { readonly asset: CanonicalAmount["asset"]; readonly decimals:
  { readonly status: "available"; readonly value: string } | { readonly status: "unavailable"; readonly reason: "missing" | "conflicting" } |
  { readonly status: "not_observed"; readonly scopeExclusionId: string } };
export const receiptUnitsClaim = (amounts: readonly ReceiptUnitValue[]) => {
  const units = new Map<string, unknown>();
  for (const amount of amounts) {
    const decimals = amount.decimals;
    const value = { asset: amount.asset, decimals: decimals.status === "available" ? { status: "available", value: decimals.value }
      : decimals.status === "unavailable" ? { status: "unavailable", reason: decimals.reason } : decimals };
    const key = canonicalJsonStringify(captureCanonicalJson(amount.asset));
    const old = units.get(key);
    if (old !== undefined && canonicalJsonStringify(captureCanonicalJson(old)) !== canonicalJsonStringify(captureCanonicalJson(value))) {
      throw new TypeError("One receipt has conflicting token-unit projections.");
    }
    units.set(key, value);
  }
  return captureCanonicalJson([...units].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => value));
};
export const receiptAmountsWithUnits = (data: IncludedReceiptData) => [
  ...data.movements.map((entry) => entry.amount),
  ...data.postState.flatMap(entry => entry.status === "observed" ? [entry.balance, entry.erc20Allowance, entry.permit2Allowance] : []),
  ...data.events.flatMap((entry) => entry.kind === "swap" ? [] : [entry.amount]),
].filter((amount): amount is CanonicalAmount => "decimals" in amount);
export const receiptUnitClaim = (data: IncludedReceiptData) => data.tokenUnitReads !== undefined
  ? captureCanonicalJson(data.tokenUnitReads) : receiptUnitsClaim(receiptAmountsWithUnits(data));
