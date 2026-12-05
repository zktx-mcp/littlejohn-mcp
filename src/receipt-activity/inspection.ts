import {CapabilityBindingRegistry, CapabilityRegistry, bindCapability, captureCanonicalJson, parseUnsignedDecimal, type ObservationAuthority, type ObservationWriter, type CanonicalClock, type CapabilityInvocationAuthority, type InvocationBoundaryPorts} from "../core/index.js";
import {canonicalAmountSchema, type CanonicalAmount} from "../evm/amounts.js";
import {erc20TransferTopic0} from "../evm/erc20-events.js";
import {dynamicFeeRequestCommitment, type DynamicFeeTransactionRequest} from "../evm/transaction-request.js";
import type {Hash32, ObservationId, UnsignedDecimal} from "../core/index.js";
import type {ChainAnchor} from "../evm/primitives.js";
import {type EvmAddress, type EvmChainId} from "../evm/identities.js";
import { createErc20CallEncoder, decodeAbiUint256Result } from "../chain/index.js";
import { compareCanonicalBlocks } from "../chain/block-order.js";
import {BlockIdentities} from "../chain/block-identities.js";
import { dynamicFeeRequestFromTransaction } from "../chain/transaction-reads.js";
import type { NormalizedIncludedTransaction } from "../chain/normalization.js";
import type { ChainInvocationContext } from "../chain/invocation-lifecycle.js";
import type { ChainInvocationPort, PinnedEvmReadPort } from "../chain/index.js";
import type { TransactionChainReadPort } from "../chain/transaction-reads.js";
import type { UniswapV4Evm } from "../protocols/uniswap-v4/evm.js";
import { normalizeReceiptActivityFailure } from "./operation-error.js";
import { receiptActivityErrorRegistry, ReceiptActivityError } from "./errors.js";
import { createUniswapV4EventDecoder } from "../protocols/uniswap-v4/events.js";
import type { UniswapV4ExpectedEffect } from "../protocols/uniswap-v4/effects.js";
import { nativeAssetUnitFor } from "../registry/native-asset.js";
import { receiptInspectionCapability, qualifiedReceiptInspectionCapability, ethereumOrdinaryReceiptInspectionCapability, observedReceiptInspectionCapability, observedReceiptQuantityClaim, receiptInspectionEvidence, admitReceiptInspection, type ReceiptInspectionSuccess, type ReceiptDetailReads } from "./contracts.js";
import { receiptFinalityClaim, receiptQuantityClaim, receiptUnitsClaim, receiptPostStateClaim, compareReceiptRequest, type RawReceiptFacts, type IncludedReceiptData, type ReceiptInspectionInput, type ReceiptUnitValue, type ReceiptAmount } from "./data.js";
import type { EvmAbiCodec } from "../chain/index.js";
import { evaluateReceiptEffects, usesQualifiedEthereumReceipt, usesObservedSwapOrApproval } from "./verification.js";
import {isQualifiedUsdcUnit, isAdmittedReceiptUnit, ordinaryUsdcLogCoverage, qualifiedReceiptLogFacts, type ReceiptTokenUnitRead} from "./qualified-observations.js";

import {nativeV4Currency} from "../protocols/uniswap-v4/identity.js";
import {ethereumMainnetId, ethereumUsdc, productChainId} from "../registry/client.js";
import {nativeTransferReportSchema, type NativeSwapReceipt} from "./native-swap.js";

export interface ReceiptDeployment {
  readonly chainId: EvmChainId;
  readonly router: EvmAddress;
  readonly poolManager: EvmAddress;
  readonly permit2: EvmAddress;
  readonly allowances: Pick<UniswapV4Evm, "erc20Allowance" | "permitAllowance" | "decodePermitAllowance">;
  readonly nativePoolId?: Hash32;
  decode(request: DynamicFeeTransactionRequest, sender: EvmAddress): {
    conditions: UniswapV4ExpectedEffect;
    terms?: NativeSwapReceipt["terms"];
  };
}

export interface NativeTransferSource {
  readonly observationAuthority: ObservationAuthority;
  readTransfers(context: ChainInvocationContext, included: NormalizedIncludedTransaction): Promise<NativeSwapReceipt["transfers"]>;
}

export interface ReceiptInspectionDependencies {
  readonly deployment?: ReceiptDeployment;
  readonly nativeTransfers?: NativeTransferSource;
  readonly chain: {
    readonly clock: CanonicalClock;
    readonly invocationAuthority: CapabilityInvocationAuthority;
    readonly invocationPorts: InvocationBoundaryPorts;
    readonly chainInvocations: ChainInvocationPort;
    readonly reads: PinnedEvmReadPort;
    readonly transactions: TransactionChainReadPort;
  };
  readonly nativeUnitAuthority: ObservationAuthority;
  readonly codec: EvmAbiCodec;
}
type Detail = {
  readonly raw: RawReceiptFacts;
  readonly units: ReadonlyMap<EvmAddress, ReceiptUnitValue["decimals"]>;
  readonly tokenUnitObservationId?: ObservationId;
  readonly postStateObservationId?: ObservationId;
};

const ordinaryReceiptLogs = (dependencies: ReceiptInspectionDependencies, value: NormalizedIncludedTransaction,
  conditions: RawReceiptFacts["conditions"], nativeSwap: NativeSwapReceipt | undefined) => {
  const {transaction, receipt} = value;
  const deployment = dependencies.deployment;
  const deltas = new Map<EvmAddress, bigint>();
  const decoder = createUniswapV4EventDecoder(dependencies.codec);
  const events: RawReceiptFacts["events"][number][] = [];
  let eventCoverage: "complete" | "unavailable" = deployment && (!deployment.nativePoolId || conditions) ? "complete" : "unavailable";
  for (const log of receipt.logs) {
    const event = log.decodedEvent;
    if (event.kind === "erc20_transfer" && receipt.status === "success") {
      const difference = (event.to === transaction.from ? BigInt(event.amountRaw) : 0n) -
        (event.from === transaction.from ? BigInt(event.amountRaw) : 0n);
      if (difference !== 0n) deltas.set(event.token, (deltas.get(event.token) ?? 0n) + difference);
    } else if (event.kind === "not_decoded" && transaction.chainScope === productChainId && conditions &&
        log.topics[0] === erc20TransferTopic0 && (conditions.kind === "swap"
          ? log.address === conditions.tokenIn || log.address === conditions.tokenOut
          : log.address === conditions.token)) eventCoverage = "unavailable";
    if (event.kind === "erc20_approval" && event.owner === transaction.from) events.push({
      kind: "erc20_approval", owner: event.owner, spender: event.spender,
      amount: { asset: { kind: "erc20", chainId: transaction.chainScope, address: event.token }, raw: event.amountRaw },
    });
    if (!deployment || (deployment.nativePoolId && !conditions)) continue;
    try {
      const swap = decoder.swap(log, deployment.poolManager);
      if (swap !== null) events.push({kind: "swap", poolId: swap.poolId, sender: swap.sender,
        ...(nativeSwap && {poolDelta: {amount0: swap.amount0, amount1: swap.amount1}})});
      const approval = decoder.approval(log, deployment.permit2);
      if (approval !== null && approval.owner === transaction.from) events.push({
        kind: "permit2_approval", owner: approval.owner, spender: approval.spender, expiration: approval.expiration,
        amount: { asset: { kind: "erc20", chainId: transaction.chainScope, address: approval.token }, raw: parseUnsignedDecimal(approval.amount) },
      });
    } catch { eventCoverage = "unavailable"; }
  }
  const movements = [...deltas].filter(([, delta]) => delta !== 0n).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([token, delta]) => ({ direction: delta < 0n ? "sent" as const : "received" as const,
      amount: { asset: { kind: "erc20" as const, chainId: transaction.chainScope, address: token }, raw: parseUnsignedDecimal((delta < 0n ? -delta : delta).toString()) } }));
  return {movements, events, eventCoverage};
};

const factsFromReceipt = (dependencies: ReceiptInspectionDependencies, input: ReceiptInspectionInput, value: NormalizedIncludedTransaction): Detail => {
  const { transaction, receipt, block } = value;
  let actualRequestCommitment: RawReceiptFacts["actualRequestCommitment"] = null;
  let conditions: UniswapV4ExpectedEffect | null = null;
  let nativeSwap: NativeSwapReceipt | undefined;
  const deployment = dependencies.deployment;
  if (deployment && deployment.chainId !== transaction.chainScope) throw new ReceiptActivityError("source_inconsistent");
  try {
    const request = dynamicFeeRequestFromTransaction(transaction);
    actualRequestCommitment = dynamicFeeRequestCommitment(request);
    if (deployment) {
      const decoded = deployment.decode(request, transaction.from);
      if (!decoded.terms) conditions = decoded.conditions;
      else if (request.to === deployment.router && decoded.conditions.kind === "swap" &&
          decoded.conditions.router === request.to && decoded.conditions.poolId === deployment.nativePoolId) {
        conditions = decoded.conditions;
        nativeSwap = {value: request.value, terms: decoded.terms, transfers: null};
      }
    }
  } catch { /* Unsupported envelopes or calls retain execution without verification. */ }
  const qualified = usesQualifiedEthereumReceipt({block, conditions, nativeSwap})
    ? qualifiedReceiptLogFacts(receipt.logs, transaction.from) : undefined;
  const {movements, events, eventCoverage} = qualified ?? ordinaryReceiptLogs(dependencies, value, conditions, nativeSwap);
  const requestComparison = compareReceiptRequest(input.reference, actualRequestCommitment);
  const allowed = conditions?.kind === "swap" ? [conditions.tokenIn, conditions.tokenOut] : [];
  return { units: new Map(), raw: {
    account: input.account, transactionHash: input.transactionHash, status: "included", actualSender: transaction.from,
    nonce: transaction.nonce, block, execution: receipt.status, requestComparison, actualRequestCommitment,
    conditions, movements, events, eventCoverage, ...(nativeSwap && {nativeSwap}),
    ...(qualified && {positionedLogs: qualified.relevantLogs, tokenUnitReads: []}),
    ...(!qualified && block.chainId === ethereumMainnetId && receipt.status === "success" &&
      {usdcLogCoverage: ordinaryUsdcLogCoverage(receipt.logs)}),
    additionalTokenEffects: movements.some((movement) => !allowed.includes(movement.amount.asset.address)), metadataComplete: false,
    fees: { payer: transaction.from, amount: { asset: { kind: "native", chainId: transaction.chainScope },
      raw: parseUnsignedDecimal((BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString()) },
      gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice },
    postState: [], finality: { status: "unavailable" },
  } };
};

function recordReceiptObservation(observations: ObservationWriter, target: typeof receiptInspectionEvidence.quantity,
  source: ObservationAuthority, value: ReturnType<typeof captureCanonicalJson>, chainAnchor?: ChainAnchor) {
  const bound = observations.bind(target.declaration);
  return observations.record(bound.slot, {source, claims: [{role: bound.roles.value, value, ...(chainAnchor && {chainAnchor})}]});
}

const unavailableTransferReadCodes = new Set(["source_unavailable", "chain_response_unavailable", "rate_limited", "runtime_busy"]);

const readDetails = async (dependencies: ReceiptInspectionDependencies, value: NormalizedIncludedTransaction, initial: Detail, context: ChainInvocationContext,
  observations: ObservationWriter, qualified: boolean, recordInitial: () => void,
  retainDetail: (detail: Detail) => void, comparisonReads: ReceiptDetailReads): Promise<{detail: Detail; failure?: {error: unknown}}> => {
  const { chain } = dependencies;
  const block = await chain.reads.resolveBlock(context, { kind: "number", blockNumber: value.block.blockNumber });
  if (compareCanonicalBlocks(block.anchor, value.block) !== 0) throw new ReceiptActivityError("source_inconsistent");
  if (qualified) recordInitial();
  const conditions = initial.raw.conditions;
  const affected = conditions === null ? [] : conditions.kind === "swap"
    ? [conditions.tokenIn, conditions.tokenOut].filter(address => address !== nativeV4Currency) : [conditions.token];
  const transfers = dependencies.nativeTransfers;
  let failure: {error: unknown} | undefined;
  let nativeSwap = initial.raw.nativeSwap;
  if (transfers && nativeSwap && initial.raw.execution === "success" && initial.raw.requestComparison === "matched") {
    let observed: NativeSwapReceipt["transfers"] = null;
    try {
      observed = await transfers.readTransfers(context, value);
    } catch (error) {
      const code = normalizeReceiptActivityFailure(error, context.signal).error.code;
      if (!qualified || context.signal.aborted || !unavailableTransferReadCodes.has(code)) throw error;
      failure = {error};
    }
    if (observed !== null) {
      const report = nativeTransferReportSchema.parse(captureCanonicalJson(observed));
      if (report.transactionHash !== initial.raw.transactionHash || report.block.chainId !== value.block.chainId ||
          report.block.blockHash !== value.block.blockHash || report.block.blockNumber !== value.block.blockNumber ||
          report.block.blockTimestamp !== value.block.blockTimestamp) throw new ReceiptActivityError("source_inconsistent");
      const bound = observations.bind(receiptInspectionEvidence.transfers.declaration);
      observations.record(bound.slot, {source: transfers.observationAuthority,
        claims: [{role: bound.roles.value, value: captureCanonicalJson(report), chainAnchor: value.block}]});
      nativeSwap = {...nativeSwap, transfers: report};
      retainDetail({raw: {...initial.raw, nativeSwap}, units: initial.units});
    }
  }
  const tokens = [...new Set([...affected, ...initial.raw.movements.flatMap((entry) => entry.amount.asset.kind === "erc20" ? [entry.amount.asset.address] : []),
    ...initial.raw.events.flatMap((entry) => entry.kind !== "swap" && entry.amount.asset.kind === "erc20" ? [entry.amount.asset.address] : [])])];
  const units = comparisonReads.units;
  const tokenUnitReads: ReceiptTokenUnitRead[] = [];
  let inconsistentTokenUnits = false;
  for (const token of qualified ? tokens.sort() : tokens) {
    try {
      const result = await chain.reads.readTokenDecimals(context, block, token);
      if (qualified) {
        const subject = {asset:{kind:"erc20" as const, chainId:ethereumMainnetId, address:token}, observedAt:chain.clock.now()};
        tokenUnitReads.push(result.status === "observed" ? {...subject, status:"observed", value:result.value}
          : {...subject, status:"reverted"});
        if (token === ethereumUsdc.address && result.status === "observed" && !isQualifiedUsdcUnit(result.value)) {
          inconsistentTokenUnits = true;
          failure = {error:new ReceiptActivityError("source_inconsistent")};
        }
      } else {
        units.set(token, result.status === "observed" ? {status:"available", value:result.value} : {status:"unavailable", reason:"missing"});
      }
    } catch (error) {
      const code = normalizeReceiptActivityFailure(error, context.signal).error.code;
      if (!qualified || context.signal.aborted || error instanceof ReceiptActivityError) throw error;
      tokenUnitReads.push({asset:{kind:"erc20", chainId:ethereumMainnetId, address:token}, observedAt:chain.clock.now(),
        status:"unavailable", failureCode:code});
      if (!failure || code === "source_inconsistent") failure = {error};
    }
  }
  tokenUnitReads.sort((a, b) => a.asset.address < b.asset.address ? -1 : a.asset.address > b.asset.address ? 1 : 0);
  const tokenUnitObservationId = tokenUnitReads.length > 0 ? recordReceiptObservation(observations, receiptInspectionEvidence.units,
    chain.reads.observationAuthority, captureCanonicalJson(tokenUnitReads), value.block) : undefined;
  const rawWithReads: RawReceiptFacts = {...initial.raw, ...(nativeSwap && {nativeSwap}), ...(qualified && {tokenUnitReads})};
  const detailWithReads = {raw:rawWithReads, units, ...(tokenUnitObservationId && {tokenUnitObservationId})};
  if (qualified) retainDetail(detailWithReads);
  if (inconsistentTokenUnits) return {detail:detailWithReads, ...(failure && {failure})};
  const encoder = await createErc20CallEncoder();
  const postState: RawReceiptFacts["postState"][number][] = [];
  for (const token of affected) {
    const call = async (to: EvmAddress, data: ReturnType<typeof encoder.balanceOf>) => {
      const result = await chain.reads.call(context, block, { to, data });
      if (result.status !== "observed") throw new TypeError("Receipt post-state is unavailable.");
      return result.value;
    };
    const deployment = dependencies.deployment;
    if (!deployment) throw new ReceiptActivityError("source_inconsistent");
    let balance: UnsignedDecimal | undefined;
    let allowance: UnsignedDecimal | undefined;
    try {
      balance = decodeAbiUint256Result(await call(token, encoder.balanceOf(value.transaction.from)));
      allowance = decodeAbiUint256Result(await call(token, deployment.allowances.erc20Allowance(value.transaction.from, deployment.permit2)));
      const permit = deployment.allowances.decodePermitAllowance(await call(deployment.permit2, deployment.allowances.permitAllowance(value.transaction.from, token, deployment.router)));
      const amount = (raw: string) => ({ asset: { kind: "erc20" as const, chainId: value.block.chainId, address: token }, raw: parseUnsignedDecimal(raw) });
      postState.push({ status: "observed", token, balance: amount(balance), erc20Allowance: amount(allowance),
        permit2Allowance: amount(permit.amount), permit2Expiration: permit.expiration });
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (balance !== undefined) {
        comparisonReads.incompletePostState.set(token, {balance, ...(allowance !== undefined && {erc20Allowance: allowance})});
      }
      postState.push({ status: "unavailable", token });
    }
  }
  const raw: RawReceiptFacts = { ...rawWithReads, metadataComplete: true, postState };
  const postStateObservationId = qualified ? recordReceiptObservation(observations, receiptInspectionEvidence.postState,
    chain.reads.observationAuthority, captureCanonicalJson(receiptPostStateClaim(raw)), raw.block) : undefined;
  return {detail: {...detailWithReads, raw, ...(postStateObservationId && {postStateObservationId})}, ...(failure && {failure})};
};

const publishFacts = (dependencies: ReceiptInspectionDependencies, detail: Detail, observations: ObservationWriter,
  finalityObservationId: IncludedReceiptData["finalityObservationId"], observedEffects: boolean, initialQuantityId?: ObservationId): IncludedReceiptData => {
  const { raw, units } = detail;
  const evidence = receiptInspectionEvidence;
  const quantityId = initialQuantityId ?? recordReceiptObservation(observations, evidence.quantity,
    dependencies.chain.transactions.observationAuthority, observedEffects ? observedReceiptQuantityClaim(raw) : receiptQuantityClaim(raw), raw.block);
  const nativeAssetUnitDefinition = nativeAssetUnitFor(raw.block.chainId);
  if (!nativeAssetUnitDefinition) throw new ReceiptActivityError("source_inconsistent");
  const nativeId = recordReceiptObservation(observations, evidence.native, dependencies.nativeUnitAuthority,
    captureCanonicalJson(nativeAssetUnitDefinition));
  const usedTokens = new Set([...raw.movements.flatMap((entry) => entry.amount.asset.kind === "erc20" ? [entry.amount.asset.address] : []),
    ...raw.postState.flatMap((entry) => entry.status === "observed" ? [entry.token] : []),
    ...raw.events.flatMap((entry) => entry.kind !== "swap" && entry.amount.asset.kind === "erc20" ? [entry.amount.asset.address] : [])]);
  const unitEntries = [...units].filter(([token]) => usedTokens.has(token)).map(([token, decimals]) => ({ asset: { kind: "erc20" as const, chainId: raw.block.chainId, address: token }, decimals }));
  const unitId = detail.tokenUnitObservationId ?? (unitEntries.length === 0 ? null : recordReceiptObservation(observations, evidence.units,
    dependencies.chain.reads.observationAuthority, receiptUnitsClaim(unitEntries), raw.block));
  const amount = (value: Pick<CanonicalAmount, "asset" | "raw">, observationId = quantityId): ReceiptAmount => {
    if (value.asset.kind === "erc20" && raw.tokenUnitReads !== undefined) {
      const address = value.asset.address;
      const read = raw.tokenUnitReads.find(entry => entry.asset.address === address);
      const base = {asset:value.asset, raw:value.raw, quantityObservationId:observationId};
      return read?.status === "observed" && isAdmittedReceiptUnit(read) ? canonicalAmountSchema.parse({...base,
        decimals:{status:"available", value:read.value, observationId:unitId}}) : base;
    }
    const unit = value.asset.kind === "native" ? { status: "available" as const, value: nativeAssetUnitDefinition.decimals } : units.get(value.asset.address);
    const id = value.asset.kind === "native" ? nativeId : unitId;
    return canonicalAmountSchema.parse({ ...value, quantityObservationId: observationId,
      decimals: unit?.status === "available" ? { ...unit, observationId: id } : unit?.status === "unavailable"
        ? { ...unit, observationIds: [id] } : { status: "not_observed", scopeExclusionId: "receipt_token_units_not_observed" } });
  };
  const transferId = observations.get(observations.bind(evidence.transfers.declaration).slot);
  const complete = { ...raw, finalityObservationId, ...(transferId && {nativeTransferObservationId: transferId}),
    quantityObservationId: quantityId, unitsObservationId: unitId, nativeUnitsObservationId: nativeId,
    movements: raw.movements.map((entry) => ({ ...entry, amount: amount(entry.amount) })),
    events: raw.events.map((entry) => entry.kind === "swap" ? entry : entry.kind === "erc20_approval" ? { ...entry, amount: amount(entry.amount) } : { ...entry, expiration: parseUnsignedDecimal(entry.expiration), amount: amount(entry.amount) }),
    fees: { ...raw.fees, amount: canonicalAmountSchema.parse(amount(raw.fees.amount)) },
    postState: raw.postState.map((entry) => entry.status === "unavailable" ? entry : { ...entry,
      balance: amount(entry.balance, detail.postStateObservationId),
      erc20Allowance: amount(entry.erc20Allowance, detail.postStateObservationId),
      permit2Allowance: amount(entry.permit2Allowance, detail.postStateObservationId), permit2Expiration: parseUnsignedDecimal(entry.permit2Expiration) }),
    effectComparison: "unavailable" as const,
  };
  const verification = evaluateReceiptEffects(complete, observedEffects ? "decoded_events" : "complete_logs");
  return { ...complete, effectComparison: verification.comparison, additionalTokenEffects: verification.additionalTokenEffects };
};

export const createReceiptInspector = (dependencies: ReceiptInspectionDependencies) => Object.freeze({
  async inspect(input: ReceiptInspectionInput, context: ChainInvocationContext,
    publish: (value: ReceiptInspectionSuccess, reads: ReceiptDetailReads | undefined) => Promise<void>,
    observeStatus: (status: ReceiptInspectionSuccess["data"]["status"]) => void,
    headers = new BlockIdentities(input.account.chainId)): Promise<ReceiptInspectionSuccess> {
    const observed = await dependencies.chain.transactions.readTransaction(context, input.transactionHash, headers);
    observeStatus(observed.status);
    const initial = observed.status === "included" ? factsFromReceipt(dependencies, input, observed.value) : undefined;
    const observedEffects = observed.status === "reorged" || (initial !== undefined && usesObservedSwapOrApproval(initial.raw));
    const definition = observedEffects ? observedReceiptInspectionCapability :
      initial && usesQualifiedEthereumReceipt(initial.raw) ? qualifiedReceiptInspectionCapability : initial?.raw.usdcLogCoverage !== undefined
        ? ethereumOrdinaryReceiptInspectionCapability : receiptInspectionCapability;
    let comparisonReads: ReceiptDetailReads | undefined;
    let detailFailure: {error: unknown} | undefined;
    const binding = bindCapability({
      definition, errorRegistry: receiptActivityErrorRegistry,
      invocationAuthority: dependencies.chain.invocationAuthority, createInvocationPorts: () => dependencies.chain.invocationPorts,
      handler: async (_input, _context, observations) => {
        if (observed.status !== "included") {
          let detail: Exclude<ReceiptInspectionSuccess["data"], {status: "included"}>;
          if (observed.status === "not_found") detail = { account: input.account, transactionHash: input.transactionHash, status: "not_found" as const };
          else if (observed.status === "reorged") detail = { account: input.account, transactionHash: input.transactionHash,
            status: "reorged" as const, actualSender: observed.transaction.from, nonce: observed.transaction.nonce, canonicalBlock: observed.canonicalBlock };
          else {
            let actualRequestCommitment = null;
            try { actualRequestCommitment = dynamicFeeRequestCommitment(dynamicFeeRequestFromTransaction(observed.transaction)); } catch { /* Unsupported envelope. */ }
            detail = { account: input.account, transactionHash: input.transactionHash, status: "pending" as const,
              nonce: observed.transaction.nonce, actualSender: observed.transaction.from, actualRequestCommitment,
              requestComparison: compareReceiptRequest(input.reference, actualRequestCommitment) };
          }
          const target = observations.bind(receiptInspectionEvidence.quantity.declaration);
          observations.record(target.slot, {source: dependencies.chain.transactions.observationAuthority,
            claims: [{role: target.roles.value, value: observedEffects ? observedReceiptQuantityClaim(detail) : receiptQuantityClaim(detail)}]});
          return {status: "success", data: detail};
        }

        if (!initial) throw new TypeError("The included receipt observation is missing.");
        let detail = initial;
        comparisonReads = {units: new Map(), incompletePostState: new Map()};
        const qualified = definition === qualifiedReceiptInspectionCapability;
        let initialQuantityId: ObservationId | undefined;
        try {
          const result = await readDetails(dependencies, observed.value, detail, context, observations, qualified, () => {
            initialQuantityId = recordReceiptObservation(observations, receiptInspectionEvidence.quantity,
              dependencies.chain.transactions.observationAuthority, receiptQuantityClaim(detail.raw), detail.raw.block);
          }, partial => {detail = partial;}, comparisonReads);
          detail = result.detail;
          detailFailure = result.failure;
        } catch (error) {
          const code = normalizeReceiptActivityFailure(error, context.signal).error.code;
          if (context.signal.aborted || error instanceof ReceiptActivityError || code === "source_inconsistent" ||
              (qualified && initialQuantityId === undefined)) {
            return {status: "failure", code, issues: []};
          }
          // Already observed movements belong to this invocation even if enrichment fails.
          detailFailure = {error};
        }

        let raw = detail.raw;
        let finalityId: IncludedReceiptData["finalityObservationId"] = null;
        try {
          raw = {...raw, finality: await dependencies.chain.transactions.finality(context, raw.block, headers)};
        } catch (error) {
          const code = normalizeReceiptActivityFailure(error, context.signal).error.code;
          if (context.signal.aborted || code === "source_inconsistent") return {status: "failure", code, issues: []};
        }
        if (raw.finality.status !== "unavailable") {
          const bound = observations.bind(receiptInspectionEvidence.finalityTarget.declaration);
          finalityId = observations.record(bound.slot, {source: dependencies.chain.transactions.observationAuthority,
            claims: [{role: bound.roles.value, value: captureCanonicalJson(receiptFinalityClaim(raw)), chainAnchor: raw.block}]});
        }
        return {status: "success", data: publishFacts(dependencies, {...detail, raw}, observations, finalityId, observedEffects, initialQuantityId)};
      },
    });
    const result = await new CapabilityBindingRegistry(new CapabilityRegistry([definition]), [binding])
      .invoke(definition, input, {signal: context.signal});
    if (!result.ok) throw new ReceiptActivityError(result.error.code);
    const inspection = admitReceiptInspection(input, result);
    await publish(inspection, comparisonReads);
    if (detailFailure) throw detailFailure.error;
    return inspection;
  },
});
