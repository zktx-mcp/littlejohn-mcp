import type {IncludedReceiptData, ReceiptAmount} from "../receipt-activity/data.js";
import {nativeTransferRole, type NativeSwapReceipt} from "../receipt-activity/native-swap.js";
import type {UniswapV4ExpectedEffect} from "../protocols/uniswap-v4/effects.js";
import { ethereumUsdc, ethereumUsdcDecimals, nativeAssetUnitDefinition, productChainId, productUsdgAsset } from "../registry/client.js";
import {nativeV4Currency} from "../protocols/uniswap-v4/identity.js";
import {v4DeadlineInstant} from "../protocols/uniswap-v4/values.js";
import { formatAmount } from "../evm/amounts.js";
import {isAdmittedReceiptUnit} from "../receipt-activity/qualified-observations.js";
import type { ExchangeReview, ReadyExchangeReview } from "../review/contracts.js";
import type { ExchangeWalletOutcome } from "../review/response-contract.js";
import {ledgerFinality, type ActivityTransactionRecord} from "../receipt-activity/contracts.js";
import {exchangeRequestContext} from "../review/exchange.js";
import { unavailableExchangeTitle, presentationCopy as copy, statusCopy, failureCopy, failureDetailsFields, networkText, amountRelationText, approvalText, approvalExpiryText, type PresentationRole } from "./presentation-copy.js";

// Shared human facts. App controls their layout; text consumers use the same
// values. Neither consumer reconstructs a Review from these sections.
export interface TransactionPresentationSection {
  readonly title: string;
  readonly lines: readonly string[];
  readonly details?: boolean;
  readonly pendingQuery?: boolean;
  readonly fields?: readonly (readonly [string, string])[];
  readonly role?: PresentationRole;
}
const tokenName = (address: string, chainId: string): string => {
  if (chainId === ethereumUsdc.chainId) {
    if (address === nativeV4Currency) return "ETH";
    if (address === ethereumUsdc.address) return "USDC";
  }
  return chainId === productUsdgAsset.chainId && address === productUsdgAsset.address ? "USDG" : `${copy.label.token} ${address}`;
};
const reviewAmount = (review: ReadyExchangeReview, address: string, raw: string): string => {
  const data = review.observation.data;
  const decimals = "replacement" in data ? data.tokenUnits.find(unit => unit.asset.address === address)?.decimals
    : address === data.intent.input.token ? data.intent.input.decimals : address === data.intent.output.token ? data.intent.output.decimals : undefined;
  return decimals === undefined ? `${copy.label.amountUnavailable} (${copy.label.rawAmount}: ${raw}; ${address})`
    : `${formatAmount(raw, decimals)} ${tokenName(address, data.intent.account.chainId)}`;
};
export const exchangeReviewSections = (review: ExchangeReview): readonly TransactionPresentationSection[] => {
  if (review.state !== "ready_for_wallet_review") {
    const failure = failureCopy(review.failure.error);
    const title = review.state === "blocked" && review.failure.error.code === "exchange_chain_action_unsupported"
      ? unavailableExchangeTitle(exchangeRequestContext(review.request)) : failure.label;
    return [{ title, lines: [failure.message] }, {title: copy.label.errorDetails, details: true,
      lines: [], fields: failureDetailsFields(review.failure.error)}];
  }
  const data = review.observation.data;
  const effect = review.expectedEffect;
  const replacement = "replacement" in data ? data.replacement : data.predecessor;
  const allowance = effect.kind === "erc20_approval" ? data.state.erc20Allowance : data.state.permit2?.amount;
  const meaning = effect.kind === "swap" ? [
    `${amountRelationText("send", effect.input.relation)} ${reviewAmount(review, effect.tokenIn, effect.input.amount)}.`,
    `${amountRelationText("receive", effect.output.relation)} ${reviewAmount(review, effect.tokenOut, effect.output.amount)}.`,
    `${copy.label.recipient}: ${effect.recipient}.`,
    ...("nativeValue" in data && data.nativeValue !== "0" ? [
      `ETH value: ${formatAmount(data.nativeValue, nativeAssetUnitDefinition.decimals)} ETH.`,
      ...(effect.basis === "received" ? [`ETH refund recipient: ${effect.payer}.`] : []),
    ] : []),
    ...("replacement" in data ? [] : [`${copy.label.poolFee}: ${formatAmount(String(data.pool.fee), "4")}%.`]),
  ] : [
    approvalText(effect.spender, reviewAmount(review, effect.token, effect.allowance), ""),
    effect.expiration === "none" ? copy.scope.approvalNoExpiry : approvalExpiryText(effect.expiration),
    ...(allowance === undefined ? [] : [`Current allowance: ${reviewAmount(review, effect.token, allowance)}.`]),
  ];
  return [
    { title: effect.kind === "swap" ? copy.label.exchangeAmounts : copy.label.approvalDetails, lines: meaning },
    { title: copy.label.accountAndFees, lines: [
      `${copy.label.account}: ${data.intent.account.address}. ${copy.label.network}: ${networkText(data.intent.account.chainId)}.`,
      `${copy.label.maximumNetworkFee}: ${formatAmount((BigInt(data.gasLimit) * BigInt(data.intent.fees.maxFeePerGas)).toString(10), nativeAssetUnitDefinition.decimals)} ETH.`,
      ...(replacement === undefined ? [] : [`${copy.label.replacesTransaction}: ${replacement.transactionHash}.`, copy.scope.replacement]),
    ] },
    { title: copy.label.warnings, lines: [
      copy.scope.walletApproval, copy.scope.revertFee,
      `Simulation returned at block ${data.block.blockNumber}. This is not an actual execution or asset movement.`,
      `${copy.label.availableUntil}: ${data.actionExpiresAt}. Wallet waiting stops at this deadline; it cannot cancel a delivered wallet request.`,
      ...(data.official === null ? [] : [copy.scope.officialClassification]),
      ...("deployment" in data ? [
        `USDC control at block ${data.block.blockNumber}: proxy administrator ${data.deployment.administrator}.`,
        `USDC pause state: ${data.deployment.paused ? "paused" : "not paused"}. Selected account: ${data.deployment.accountBlacklisted ? "blocked" : "not blocked"}.`,
      ] : []),
      ...("contracts" in data ? data.contracts : []).flatMap(({ role, facts }) => {
        const subject = role.replaceAll("_", " ");
        return [
          ...(facts.proxy.status === "resolved" ? [`${subject}: a proxy implementation was resolved; code and control facts can change.`] : []),
          ...(facts.controls.owner.status === "observed" ? [`${subject} ${copy.label.owner}: ${facts.controls.owner.value}.`] : facts.controls.owner.status === "unavailable" ? [`${subject}: owner could not be established.`] : []),
          ...(facts.controls.paused.status === "observed" ? [`${subject}: pause state ${facts.controls.paused.value ? "paused" : "not paused"} was observed.`] : facts.controls.paused.status === "unavailable" ? [`${subject}: pause state is unavailable.`] : []),
          ...(facts.controls.defaultAdmins.status === "observed" ? facts.controls.defaultAdmins.members.map(member => `${subject} ${copy.label.administrator}: ${member}.`) : facts.controls.defaultAdmins.status === "not_declared" ? [] : [`${subject}: administrator coverage is ${facts.controls.defaultAdmins.status.replaceAll("_", " ")}.`]),
        ];
      }),
      "Only the declared contract controls and simulation coverage are established; future state and wallet-private requests are not known.",
    ] },
    { title: copy.label.transactionDetails, details: true, lines: [
      `${copy.label.nonce}: ${data.state.confirmedNonce}. ${copy.label.gasLimit}: ${data.gasLimit}${"replacement" in data ? " (preserved from the pending request)" : data.gasLimitSource === "estimate" ? " (network estimate proposal)" : " (selected)"}.`,
      `${copy.label.maximumFeePerGas}: ${data.intent.fees.maxFeePerGas} wei/gas. ${copy.label.priorityFeeLimit}: ${data.intent.fees.maxPriorityFeePerGas} wei/gas.`,
      ...(effect.kind === "swap" ? [`Quantity basis: ${effect.basis}. Pool: ${effect.poolId}. Onchain deadline: ${effect.deadline}.`] : []),
      ...(replacement === undefined ? [] : [`Original fee caps: ${replacement.fees.maxFeePerGas} wei/gas maximum, ${replacement.fees.maxPriorityFeePerGas} wei/gas priority.`]),
    ] },
  ];
};
export const walletReceiptLookupText = (status: Extract<ExchangeWalletOutcome, {status: "hash_returned"}>["lookup"]): string =>
  ({
    not_started: "Chain lookup was not started.", failed: "Chain lookup did not complete.",
    completed: "Chain lookup completed. See stored activity for the observed result.",
  })[status];

export const walletOutcomePresentation = (value: ExchangeWalletOutcome) => {
  const state = value.status === "wallet_rejected" ? statusCopy.rejected : statusCopy[value.status];
  if (value.status !== "hash_returned") return {state, lines: []};
  return {state, lines: [
    `${copy.label.transactionHash}: ${value.transactionHash}`,
    value.recording === "failed" ? copy.label.hashNotRecorded : "The hash was recorded in local activity.",
    walletReceiptLookupText(value.lookup),
  ]};
};
export const walletOutcomeText = (value: ExchangeWalletOutcome): string => {
  const {state, lines} = walletOutcomePresentation(value);
  return [state.message, ...lines].join("\n");
};
const amountText = (amount: ReceiptAmount): string => "decimals" in amount && amount.decimals.status === "available"
  ? `${formatAmount(amount.raw, amount.decimals.value)} ${amount.asset.kind === "native" ? "ETH" : tokenName(amount.asset.address, amount.asset.chainId)}`
  : `${copy.label.amountUnavailable} (${copy.label.rawAmount}: ${amount.raw}; ${amount.asset.kind === "native" ? "ETH" : amount.asset.address})`;
type LedgerSubject = Pick<ActivityTransactionRecord, "account" | "transactionHash">;
const ledgerTargetFields = (subject: LedgerSubject): readonly (readonly [string, string])[] => [
  [copy.label.account, subject.account.address], [copy.label.network, networkText(subject.account.chainId)],
  [copy.label.transactionHash, subject.transactionHash],
];
export const transactionLookupSections = (record: ActivityTransactionRecord | null, request: LedgerSubject): readonly TransactionPresentationSection[] =>
  record === null ? [{title: statusCopy.not_found.label, fields: ledgerTargetFields(request),
    lines: [statusCopy.not_found.message, copy.scope.history]}] : transactionRecordSections(record);

export const transactionListSections = (page: {account: LedgerSubject["account"]; records: readonly ActivityTransactionRecord[]}): readonly TransactionPresentationSection[] =>
  page.records.length > 0 ? page.records.flatMap(transactionRecordSections) : [{title: copy.title.transactions,
    fields: [[copy.label.account, page.account.address], [copy.label.network, networkText(page.account.chainId)]],
    lines: [copy.scope.empty, copy.scope.history]}];

const nativeTransferLabels = {
  settlement: "Pool settlement", pool_deposit: "Gross ETH paid to PoolManager", refund: "ETH refund", release: "Pool release to Router",
  payout: "Final ETH payout", direct_payout: "Direct ETH payout from pool", other: "Other ETH movement",
} as const;

const recordedApprovalExpiry = (seconds: string): string => {
  try { return approvalExpiryText(v4DeadlineInstant(seconds)); }
  catch { return `Approval expiry: ${seconds} seconds since the Unix epoch. UTC timestamp unavailable.`; }
};

const nativePaymentLines = (reviewed: boolean, swap: Extract<UniswapV4ExpectedEffect, {kind:"swap"}>, payment: NativeSwapReceipt,
  charge?: bigint) => [
  `Transaction value: ${payment.value} wei.`,
  payment.terms.kind !== "payout" ? `${reviewed ? "Reviewed" : "Decoded"} refund recipient: ${payment.terms.refundRecipient}.` :
    `${reviewed ? "Reviewed" : "Decoded"} ETH payout: ${payment.terms.route === "direct" ? "direct" : "via Router"} to ${swap.recipient}.`,
  ...(charge === undefined ? [] : [`Observed ETH swap charge: ${charge} wei.`]),
  ...(payment.transfers ? payment.transfers.transfers.map(leg =>
    `${nativeTransferLabels[nativeTransferRole(swap, payment.terms, leg)]}: ${leg.from} → ${leg.to}, ${leg.wei} wei.`)
    : ["Transaction-specific ETH movements are unavailable."]),
];

const poolRefundCharge = (data: IncludedReceiptData) => {
  if (data.nativeSwap?.terms.kind !== "pool_refund" || data.conditions?.kind !== "swap") return undefined;
  const swaps = data.events.filter(entry => entry.kind === "swap");
  const event = swaps[0];
  if (swaps.length !== 1 || event?.poolId !== data.conditions.poolId || event.sender !== data.conditions.router) return undefined;
  const raw = event.poolDelta?.amount0;
  return raw !== undefined && BigInt(raw) < 0n ? -BigInt(raw) : undefined;
};

export const transactionRecordSections = (record: ActivityTransactionRecord): readonly TransactionPresentationSection[] => {
  const data = record.inspection?.data;
  const proof = ledgerFinality(record);
  const state = data === undefined ? statusCopy.hash_returned : data.status === "included" ? statusCopy[data.execution] : statusCopy[data.status];
  const result: TransactionPresentationSection[] = [{title: state.label, role: state.role, lines: [state.message],
    fields: [...ledgerTargetFields(record), ["Record source", {wallet:"Wallet",wallet_recovered:"Recovered wallet hash",user_lookup:"User lookup"}[record.origin.kind]],
      ["Record received",record.receivedAt], ...(record.origin.kind === "user_lookup" ? [] : [[ "Wallet hash received",record.origin.walletHashReceivedAt ?? "Time unavailable"] as const]),
      ...(record.origin.kind === "wallet_recovered" ? [["Recovered at",record.origin.recoveredAt] as const] : [])],
    ...(data?.status === "pending" ? {pendingQuery: true} : {})}];
  if (data?.status === "pending") result.push({title: copy.label.transactionDetails, details: true,
    lines: [`${copy.label.nonce}: ${data.nonce}. ${copy.label.requestCheck}: ${copy.comparison[record.requestComparison]}.`]});
  const usdcCoverage = data?.status === "included" ? data.usdcLogCoverage : undefined;
  const incompleteRobinhoodLogs = data?.status === "included" && data.block.chainId === productChainId &&
    data.conditions !== null && data.execution === "success" && data.eventCoverage !== "complete";
  if (data?.status === "included") result.push(
    {title: copy.label.accountAndFees, lines: [
      ...(data.nativeSwap && data.conditions?.kind === "swap"
        ? nativePaymentLines(data.requestComparison === "matched", data.conditions, data.nativeSwap, poolRefundCharge(data)) : []),
      ...(incompleteRobinhoodLogs
        ? ["Relevant receipt logs could not all be decoded. Token amounts shown are based on decoded logs."] : []),
      ...(usdcCoverage?.transfers === false ? ["USDC transfer coverage is incomplete."] : []),
      ...data.movements.map(({direction, amount}) => {
        const label = direction === "sent" ? copy.label.sent : copy.label.received;
        const partialUsdc = usdcCoverage?.transfers === false && amount.asset.kind === "erc20" &&
          amount.asset.address === ethereumUsdc.address;
        return `${partialUsdc ? `${label} from decoded USDC transfers (partial)` : label}: ${amountText(amount)}.`;
      }),
      `${copy.label.networkFee}: ${amountText(data.fees.amount)}.`,
      ...(usdcCoverage?.approvals === false ? ["USDC approval coverage is incomplete."] : []),
      ...data.events.flatMap(event => event.kind === "swap" ? [] : [
        `${copy.label.approvedAmount}: ${amountText(event.amount)}. ${copy.label.spender}: ${event.spender}.`,
        event.kind === "permit2_approval" ? recordedApprovalExpiry(event.expiration) : copy.scope.approvalNoExpiry,
      ]),
    ]},
    {title: copy.label.dataLimits, lines: [
      `${copy.label.requestCheck}: ${copy.comparison[record.requestComparison]}. ${copy.label.effectCheck}: ${copy.comparison[data.effectComparison]}.`,
      `${copy.label.networkConfirmation}: ${copy.finality[proof?.claim.finality.status ?? "unavailable"]}.`,
      ...(proof ? [`Confirmation head: ${proof.claim.finality.head.blockNumber} (${proof.claim.finality.head.blockHash}).`,
        `Confirmation observed: ${proof.source.observedAt} · ${proof.source.invocationId}.`] : []),
      ...(data.nativeTransferObservationId ? record.inspection!.evidence.sources.filter(source => source.observationId === data.nativeTransferObservationId)
        .map(source => `ETH movements observed: ${source.observedAt} · ${source.invocationId}.`) : []),
      ...(proof?.claim.finality.status === "safe" ? [copy.scope.safeBlock] : []),
      ...(data.metadataComplete ? [] : ["Token units or post-transaction details are incomplete; known execution and fees remain recorded."]),
      ...(data.positionedLogs && data.eventCoverage !== "complete" ? ["Decoding of relevant receipt logs is incomplete."] : []),
      ...(data.tokenUnitReads ?? []).flatMap(read => {
        if (isAdmittedReceiptUnit(read)) return [];
        const name = tokenName(read.asset.address, read.asset.chainId);
        return [read.status === "observed"
          ? `${name} unit conflict: the contract returned ${read.value} decimals instead of ${ethereumUsdcDecimals}.`
          : `${name} unit lookup ${read.status === "reverted" ? "reverted" : "did not complete"}.`];
      }),
      ...(data.additionalTokenEffects ? ["Additional token effects were observed outside the declared action."] : []),
    ]},
    {title: copy.label.transactionDetails, details: true, lines: [
      `${copy.label.block}: ${data.block.blockNumber}.`,
      `Gas charged: ${data.fees.gasUsed} at ${data.fees.effectiveGasPrice} wei/gas.`,
      ...(incompleteRobinhoodLogs ? data.events.flatMap(event => event.kind === "swap"
        ? [`Decoded Swap: pool ${event.poolId}, sender ${event.sender}.`] : []) : []),
      "These balances and allowances corroborate the result; they are not transaction-attributable deltas.",
      ...data.postState.flatMap(entry => entry.status === "unavailable" ? [`${copy.label.token} ${entry.token}: ${copy.label.unavailable}.`] : [
        `${copy.label.balance}: ${amountText(entry.balance)}.`, `Token allowance to Permit2: ${amountText(entry.erc20Allowance)}.`,
        `Router allowance: ${amountText(entry.permit2Allowance)}; expiry Unix seconds ${entry.permit2Expiration}.`,
      ]),
    ]},
  );
  return result;
};
export const transactionSectionsText = (sections: readonly TransactionPresentationSection[]): string =>
  sections.map(section => `${section.title}\n${[...section.lines, ...(section.fields ?? []).map(([label, value]) => `${label}: ${value}`)].join("\n")}`).join("\n\n");
