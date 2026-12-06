import type {IncludedReceiptData, ReceiptAmount} from "../receipt-activity/data.js";
import {nativeTransferRole, verifiedNativeSwapAmount, type NativeSwapReceipt} from "../receipt-activity/native-swap.js";
import type {UniswapV4ExpectedEffect} from "../protocols/uniswap-v4/effects.js";
import { ethereumUsdc, ethereumUsdcDecimals, nativeAssetUnitDefinition, productChainId, productUsdgAsset } from "../registry/client.js";
import {nativeV4Currency} from "../protocols/uniswap-v4/identity.js";
import {ethereumV4Execution, uniswapV4ContractAddresses} from "../protocols/uniswap-v4/deployment.js";
import {v4DeadlineInstant} from "../protocols/uniswap-v4/values.js";
import { formatAmount } from "../evm/amounts.js";
import {isAdmittedReceiptUnit} from "../receipt-activity/qualified-observations.js";
import type { ExchangeReview, ReadyExchangeReview } from "../review/contracts.js";
import type { ExchangeWalletOutcome } from "../review/response-contract.js";
import {ledgerFinality, type ActivityTransactionRecord} from "../receipt-activity/contracts.js";
import {exchangeRequestContext} from "../review/exchange.js";
import { unavailableExchangeTitle, presentationCopy as copy, statusCopy, failureCopy, failureDetailsFields, networkText, amountRelationText, approvalText, approvalExpiryText, cardTimeText, type PresentationRole } from "./presentation-copy.js";

// Shared human facts. App controls their layout; text consumers use the same
// values. Neither consumer reconstructs a Review from these sections.
type TransactionPresentationField = readonly [label: string, value: string];

export interface TransactionPresentationSection {
  readonly title: string;
  readonly lines: readonly string[];
  readonly details?: boolean;
  readonly pendingQuery?: boolean;
  readonly fields?: readonly TransactionPresentationField[];
  readonly tableLabel?: string;
  readonly role?: PresentationRole;
}
const tokenName = (address: string, chainId: string): string => {
  if (chainId === ethereumUsdc.chainId) {
    if (address === nativeV4Currency) return "ETH";
    if (address === ethereumUsdc.address) return "USDC";
  }
  return chainId === productUsdgAsset.chainId && address === productUsdgAsset.address ? "USDG" : `${copy.label.token} ${address}`;
};
const reviewAmount = (review: ReadyExchangeReview, address: string, raw: string, layout: "text" | "card"): string => {
  const data = review.observation.data;
  const decimals = "replacement" in data ? data.tokenUnits.find(unit => unit.asset.address === address)?.decimals
    : address === data.intent.input.token ? data.intent.input.decimals : address === data.intent.output.token ? data.intent.output.decimals : undefined;
  const chainId = data.intent.account.chainId;
  const member = data.official?.member;
  const label = layout === "card" && chainId === productChainId && member?.contractAddress === address
    ? member.sourceSymbol ?? member.sourceName
    : undefined;
  return decimals === undefined ? `${copy.label.amountUnavailable} (${copy.label.rawAmount}: ${raw}; ${address})`
    : `${formatAmount(raw, decimals)} ${label ?? tokenName(address, chainId)}`;
};

const spenderName = (chainId: string, address: string): string | undefined => {
  const deployment = chainId === productChainId ? uniswapV4ContractAddresses : chainId === ethereumUsdc.chainId ? ethereumV4Execution : undefined;
  return address === deployment?.permit2 ? "Permit2" : address === deployment?.router ? "Uniswap Router" : undefined;
};

export const exchangeReviewSections = (
  review: ExchangeReview, layout: "text" | "card" = "text",
): readonly TransactionPresentationSection[] => {
  if (review.state !== "ready_for_wallet_review") {
    const failure = failureCopy(review.failure.error);
    const title = review.state === "blocked" && review.failure.error.code === "exchange_chain_action_unsupported"
      ? unavailableExchangeTitle(exchangeRequestContext(review.request)) : failure.label;
    return [{ title, lines: [failure.message] }, {title: copy.label.errorDetails, details: true,
      lines: [], fields: failureDetailsFields(review.failure.error)}];
  }
  const data = review.observation.data;
  const effect = review.expectedEffect;
  const card = layout === "card";
  const account = data.intent.account;
  const replacement = "replacement" in data ? data.replacement : data.predecessor;
  const allowance = effect.kind === "erc20_approval" ? data.state.erc20Allowance : data.state.permit2?.amount;
  const quotedAmount = card && effect.kind === "swap" && "quote" in data
    ? reviewAmount(review, effect.basis === "sent" ? effect.tokenOut : effect.tokenIn, data.quote.amount, layout)
    : undefined;
  const swapAmounts = effect.kind === "swap" ? {
    send: [amountRelationText("send", effect.input.relation), reviewAmount(review, effect.tokenIn, effect.input.amount, layout)],
    receive: [amountRelationText("receive", effect.output.relation), reviewAmount(review, effect.tokenOut, effect.output.amount, layout)],
    estimate: quotedAmount === undefined ? null : [`Expected ${effect.basis === "sent" ? "to receive" : "to send"}`, quotedAmount],
  } satisfies Record<string, TransactionPresentationField | null> : null;
  const swapTerms: readonly TransactionPresentationField[] = effect.kind === "swap" ? [
    [copy.label.recipient, card && effect.recipient === account.address ? "Your account" : effect.recipient],
    ...("nativeValue" in data && data.nativeValue !== "0" ? [
      ["ETH value", `${formatAmount(data.nativeValue, nativeAssetUnitDefinition.decimals)} ETH`] as const,
      ...(effect.basis === "received" ? [["ETH refund recipient", card && effect.payer === account.address ? "Your account" : effect.payer] as const] : []),
    ] : []),
    ...("replacement" in data ? [] : [[copy.label.poolFee, `${formatAmount(String(data.pool.fee), "4")}%`] as const]),
  ] : [];
  const currentAllowance = effect.kind === "swap" || allowance === undefined ? [] : [`Current allowance: ${reviewAmount(review, effect.token, allowance, layout)}.`];
  const approvalLines = effect.kind === "swap" || card ? [] : [
    approvalText(effect.spender, reviewAmount(review, effect.token, effect.allowance, layout), ""),
    effect.expiration === "none" ? copy.scope.approvalNoExpiry : approvalExpiryText(effect.expiration),
    ...currentAllowance,
  ];
  const deadline = `${copy.label.availableUntil}: ${data.actionExpiresAt}.`;
  const networkFee = `${formatAmount((BigInt(data.gasLimit) * BigInt(data.intent.fees.maxFeePerGas)).toString(10), nativeAssetUnitDefinition.decimals)} ETH`;
  const walletWaiting = "Wallet waiting stops at this deadline; it cannot cancel a delivered wallet request.";
  const simulation = `Simulation returned at block ${data.block.blockNumber}. This is not an actual execution or asset movement.`;
  const coverage = "Only the declared contract controls and simulation coverage are established; future state and wallet-private requests are not known.";
  const controls = "deployment" in data ? [
    {text: `USDC control at block ${data.block.blockNumber}: proxy administrator ${data.deployment.administrator}.`, detail: true},
    // An admitted Ethereum review has an unpaused USDC and an unblocked account.
    {text: `USDC pause state: ${data.deployment.paused ? "paused" : "not paused"}. Selected account: ${data.deployment.accountBlacklisted ? "blocked" : "not blocked"}.`, detail: true},
  ] : ("contracts" in data ? data.contracts : []).flatMap(({ role, facts }) => {
    const subject = role.replaceAll("_", " ");
    return [
      ...(facts.proxy.status === "resolved" ? [{text: `${subject}: a proxy implementation was resolved; code and control facts can change.`, detail: true}] : []),
      ...(facts.controls.owner.status === "observed" ? [{text: `${subject} ${copy.label.owner}: ${facts.controls.owner.value}.`, detail: true}]
        : facts.controls.owner.status === "unavailable" ? [{text: `${subject}: owner could not be established.`, detail: false}] : []),
      ...(facts.controls.paused.status === "observed" ? [{text: `${subject}: pause state ${facts.controls.paused.value ? "paused" : "not paused"} was observed.`, detail: !facts.controls.paused.value}]
        : facts.controls.paused.status === "unavailable" ? [{text: `${subject}: pause state is unavailable.`, detail: false}] : []),
      ...(facts.controls.defaultAdmins.status === "observed" ? facts.controls.defaultAdmins.members.map(member => ({text: `${subject} ${copy.label.administrator}: ${member}.`, detail: true}))
        : facts.controls.defaultAdmins.status === "not_declared" ? [] : [{text: `${subject}: administrator coverage is ${facts.controls.defaultAdmins.status.replaceAll("_", " ")}.`, detail: false}]),
    ];
  });
  const assetFields: readonly TransactionPresentationField[] = card &&
    (data.official?.member.sourceSymbol !== undefined || data.official?.member.sourceName !== undefined)
    ? [[copy.label.tokenAddress, data.official.member.contractAddress]] : [];
  const identityFields: readonly TransactionPresentationField[] = [[copy.label.account, account.address],
    [copy.label.network, networkText(account.chainId)]];
  const maximumFee: TransactionPresentationField = [copy.label.maximumNetworkFee, networkFee];
  const expiry: TransactionPresentationField = [copy.label.availableUntil, cardTimeText(data.actionExpiresAt)];
  const approvalFields: readonly TransactionPresentationField[] = effect.kind === "swap" ? [] : [
    [copy.label.spender, spenderName(account.chainId, effect.spender) ?? effect.spender],
    ["Allowance limit", reviewAmount(review, effect.token, effect.allowance, "card")],
    [copy.label.approvalExpires, effect.expiration === "none" ? "No automatic expiry" : cardTimeText(effect.expiration)],
  ];
  const primary: readonly TransactionPresentationSection[] = card ? [{
    title: "",
    lines: replacement === undefined ? [] : [copy.scope.replacement],
    tableLabel: swapAmounts === null ? "Token approval" : "Swap review",
    fields: [...(swapAmounts === null ? approvalFields : [swapAmounts.send, ...(swapAmounts.estimate === null ? [] : [swapAmounts.estimate]), swapAmounts.receive]),
      maximumFee, ...identityFields, ...swapTerms, expiry,
      ...(replacement === undefined ? [] : [[copy.label.replacesTransaction, replacement.transactionHash] as const])],
  }] : [
    { title: effect.kind === "swap" ? copy.label.exchangeAmounts : copy.label.approvalDetails,
      lines: swapAmounts === null ? approvalLines : [
        `${swapAmounts.send[0]} ${swapAmounts.send[1]}.`, `${swapAmounts.receive[0]} ${swapAmounts.receive[1]}.`,
        ...swapTerms.map(([label, value]) => `${label}: ${value}.`),
      ] },
    { title: copy.label.accountAndFees,
      lines: [
      `${copy.label.account}: ${account.address}. ${copy.label.network}: ${networkText(account.chainId)}.`,
      `${copy.label.maximumNetworkFee}: ${networkFee}.`,
      ...(replacement === undefined ? [] : [`${copy.label.replacesTransaction}: ${replacement.transactionHash}.`, copy.scope.replacement]),
    ] },
  ];
  return [
    ...primary,
    { title: card ? "" : copy.label.warnings, lines: [
      ...(card ? [] : [copy.scope.walletApproval, copy.scope.revertFee, simulation, `${deadline} ${walletWaiting}`]),
      ...(card || data.official === null ? [] : [copy.scope.officialClassification]),
      ...controls.filter(control => !card || !control.detail).map(control => control.text),
      ...(card ? [] : [coverage]),
    ] },
    { title: copy.label.transactionDetails, details: true,
      ...(card && {fields: [...assetFields, [copy.label.availableUntil, data.actionExpiresAt],
        ...(effect.kind === "swap" ? [] : [[copy.label.spender, effect.spender] as const,
          ...(effect.expiration === "none" ? [] : [[copy.label.approvalExpires, effect.expiration] as const])])]}),
      lines: [
      ...(card ? [simulation, coverage, walletWaiting, copy.scope.revertFee,
        ...(data.official === null ? [] : [copy.scope.officialClassification]),
        ...currentAllowance,
        ...controls.filter(control => control.detail).map(control => control.text)] : []),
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
const isDisplayableReceiptAmount = (amount: ReceiptAmount): amount is ReceiptAmount & {decimals: {status: "available"; value: string}} =>
  "decimals" in amount && amount.decimals.status === "available";

const amountText = (amount: ReceiptAmount, showRaw = true): string => isDisplayableReceiptAmount(amount)
  ? `${formatAmount(amount.raw, amount.decimals.value)} ${amount.asset.kind === "native" ? "ETH" : tokenName(amount.asset.address, amount.asset.chainId)}`
  : showRaw ? `${copy.label.amountUnavailable} (${copy.label.rawAmount}: ${amount.raw}; ${amount.asset.kind === "native" ? "ETH" : amount.asset.address})`
    : copy.label.amountUnavailable;
type LedgerSubject = Pick<ActivityTransactionRecord, "account" | "transactionHash">;
const ledgerAccountFields = (account: LedgerSubject["account"]): readonly (readonly [string, string])[] => [
  [copy.label.account, account.address], [copy.label.network, networkText(account.chainId)],
];
const ledgerTargetFields = (subject: LedgerSubject): readonly (readonly [string, string])[] => [
  ...ledgerAccountFields(subject.account), [copy.label.transactionHash, subject.transactionHash],
];
export const transactionLookupSections = (
  record: ActivityTransactionRecord | null, request: LedgerSubject, layout: "text" | "card" = "text",
): readonly TransactionPresentationSection[] =>
  record === null ? [{title: statusCopy.not_found.label, fields: ledgerTargetFields(request),
    lines: layout === "card" ? [statusCopy.not_found.message] : [statusCopy.not_found.message, copy.scope.history]}] : transactionRecordSections(record, layout);

export const transactionListSections = (
  page: {account: LedgerSubject["account"]; records: readonly ActivityTransactionRecord[]},
  layout: "text" | "card" = "text",
): readonly TransactionPresentationSection[] => {
  if (page.records.length === 0) return [{title: copy.title.transactions,
    fields: ledgerAccountFields(page.account), lines: layout === "card" ? ["No recorded transactions."] : [copy.scope.empty, copy.scope.history]}];
  return layout === "card" ? [
    {title: "", fields: ledgerAccountFields(page.account), lines: []},
    ...page.records.flatMap(record => transactionRecordSections(record, "card_list").map(section =>
      section.details && page.records.length > 1 ? {...section, title: `${section.title} · ${record.transactionHash}`} : section)),
  ] : page.records.flatMap(record => transactionRecordSections(record));
};

const nativeTransferLabels = {
  settlement: "Pool settlement", pool_deposit: "Gross ETH paid to PoolManager", refund: "ETH refund", release: "Pool release to Router",
  payout: "Final ETH payout", direct_payout: "Direct ETH payout from pool", other: "Other ETH movement",
} as const;

const recordedApprovalExpiry = (seconds: string, card = false): string => {
  try {
    const timestamp = v4DeadlineInstant(seconds);
    return card ? `Approval expires: ${cardTimeText(timestamp)}.` : approvalExpiryText(timestamp);
  } catch {
    return card ? "Approval expiration time unavailable." : `Approval expiry: ${seconds} seconds since the Unix epoch. UTC timestamp unavailable.`;
  }
};

const nativePaymentLines = (reviewed: boolean, swap: Extract<UniswapV4ExpectedEffect, {kind:"swap"}>, payment: NativeSwapReceipt,
  charge?: bigint) => [
  `Transaction value: ${payment.value} wei.`,
  payment.terms.kind !== "payout" ? `${reviewed ? "Reviewed" : "Decoded"} refund recipient: ${payment.terms.refundRecipient}.` :
    `${reviewed ? "Reviewed" : "Decoded"} ETH payout: ${payment.terms.route === "direct" ? "direct" : "via Router"} to ${swap.recipient}.`,
  ...(charge === undefined ? [] : [`Observed ETH swap charge: ${charge} wei.`]),
  ...(payment.transfers ? payment.transfers.transfers.map(leg =>
    `${nativeTransferLabels[nativeTransferRole(swap, payment.terms, leg)]}: ${leg.from} → ${leg.to}, ${leg.wei} wei.`)
    : []),
];

const observedNativePoolDelta = (data: IncludedReceiptData) => {
  if (data.conditions?.kind !== "swap") return undefined;
  const swaps = data.events.filter(entry => entry.kind === "swap");
  const event = swaps[0];
  if (swaps.length !== 1 || event?.poolId !== data.conditions.poolId || event.sender !== data.conditions.router) return undefined;
  return event.poolDelta;
};

export const transactionRecordSections = (
  record: ActivityTransactionRecord, layout: "text" | "card" | "card_list" = "text",
): readonly TransactionPresentationSection[] => {
  const card = layout !== "text";
  const data = record.inspection?.data;
  const proof = ledgerFinality(record);
  const state = data === undefined ? statusCopy.hash_returned : data.status === "included" ? statusCopy[data.execution] : statusCopy[data.status];
  const originFields: readonly (readonly [string, string])[] = [
    ["Record source", {wallet:"Wallet",wallet_recovered:"Recovered wallet hash",user_lookup:"User lookup"}[record.origin.kind]],
      ["Record received",record.receivedAt], ...(record.origin.kind === "user_lookup" ? [] : [[ "Wallet hash received",record.origin.walletHashReceivedAt ?? "Time unavailable"] as const]),
      ...(record.origin.kind === "wallet_recovered" ? [["Recovered at",record.origin.recoveredAt] as const] : []),
  ];
  const target: readonly (readonly [string, string])[] = layout === "card_list"
    ? [[copy.label.transactionHash, record.transactionHash]]
    : ledgerTargetFields(record);
  const date: TransactionPresentationField = data?.status === "included"
    ? ["Block time", data.block.blockTimestamp] : ["Recorded at", record.receivedAt];
  const detailsFields: readonly TransactionPresentationField[] = card
    ? [[copy.label.transactionHash, record.transactionHash], date, ...originFields] : originFields;
  const compared = data?.status === "included"
    ? `${copy.label.requestCheck}: ${copy.comparison[record.requestComparison]}. ${copy.label.effectCheck}: ${copy.comparison[data.effectComparison]}.`
    : undefined;
  const showMismatch = card && data?.status === "included" &&
    (record.requestComparison === "mismatched" || data.effectComparison === "mismatched");
  const kind = data?.status !== "included" || data.conditions === null ? null
    : data.conditions.kind === "swap" ? "Swap" : "Token approval";
  const cardFields: readonly TransactionPresentationField[] = [
    ...(layout === "card_list" ? target : ledgerAccountFields(record.account)),
    [date[0], cardTimeText(date[1])],
    ...(data?.status === "included" ? [[copy.label.networkConfirmation, copy.finality[proof?.claim.finality.status ?? "unavailable"]] as const] : []),
  ];
  const result: TransactionPresentationSection[] = [{title: card && kind !== null ? `${kind} · ${state.label}` : state.label, role: state.role,
    lines: card && data?.status === "included" ? (showMismatch ? [record.origin.kind === "user_lookup"
      ? "The recorded outcome differs from the transaction request." : "The transaction or its result differs from the review."]
      : record.origin.kind !== "user_lookup" && data.execution === "success" &&
        (record.requestComparison === "unavailable" || data.effectComparison === "unavailable") ? ["Could not confirm the full result against the review."] : []) : [state.message],
    fields: card ? cardFields : [...target, ...originFields],
    ...(data?.status === "pending" ? {pendingQuery: true} : {})}];
  if (data?.status === "pending") result.push({title: copy.label.transactionDetails, details: true,
    ...(card && {fields: detailsFields}),
    lines: [`${copy.label.nonce}: ${data.nonce}. ${copy.label.requestCheck}: ${copy.comparison[record.requestComparison]}.`]});
  else if (card && data?.status !== "included") result.push({title: copy.label.transactionDetails, details: true, lines: [], fields: detailsFields});
  const usdcCoverage = data?.status === "included" ? data.usdcLogCoverage : undefined;
  const incompleteRobinhoodLogs = data?.status === "included" && data.block.chainId === productChainId &&
    data.conditions !== null && data.execution === "success" && data.eventCoverage !== "complete";
  if (data?.status !== "included") return result;

  const poolDelta = data.nativeSwap === undefined ? undefined : observedNativePoolDelta(data);
  const charge = data.nativeSwap?.terms.kind === "pool_refund" && poolDelta !== undefined && BigInt(poolDelta.amount0) < 0n
    ? -BigInt(poolDelta.amount0) : undefined;
  const native = data.nativeSwap && data.conditions?.kind === "swap"
    ? {payment: data.nativeSwap, conditions: data.conditions}
    : undefined;
  const paymentDetails = native === undefined ? []
    : nativePaymentLines(data.requestComparison === "matched", native.conditions, native.payment, charge);
  const paymentLimitation = native?.payment.transfers === null ? ["Transaction-specific ETH movements are unavailable."] : [];
  const nativeAmounts: TransactionPresentationField[] = [];
  if (card && native !== undefined && data.execution === "success") {
    const amount = verifiedNativeSwapAmount(native.conditions, native.payment, poolDelta);
    nativeAmounts.push([native.payment.terms.kind === "payout" ? "ETH received" : "ETH paid",
      amount === undefined ? "Unconfirmed" : `${formatAmount(amount.toString(), nativeAssetUnitDefinition.decimals)} ETH`]);
  }
  const proofLines = proof ? [
    `Confirmation head: ${proof.claim.finality.head.blockNumber} (${proof.claim.finality.head.blockHash}).`,
    `Confirmation observed: ${proof.source.observedAt}${card ? "." : ` · ${proof.source.invocationId}.`}`,
  ] : [];
  const transferEvidence = data.nativeTransferObservationId ? record.inspection!.evidence.sources
    .filter(source => source.observationId === data.nativeTransferObservationId)
    .map(source => `ETH movements observed: ${source.observedAt}${card ? "." : ` · ${source.invocationId}.`}`) : [];

  const transferLimitations = [
    ...(incompleteRobinhoodLogs ? ["Relevant receipt logs could not all be decoded. Token amounts shown are based on decoded logs."] : []),
    ...(usdcCoverage?.transfers === false ? ["USDC transfer coverage is incomplete."] : []),
  ];
  const receiptAmounts: readonly TransactionPresentationField[] = [
    ...data.movements.map(({direction, amount}): TransactionPresentationField => {
      const label = direction === "sent" ? copy.label.sent : copy.label.received;
      const partialUsdc = usdcCoverage?.transfers === false && amount.asset.kind === "erc20" && amount.asset.address === ethereumUsdc.address;
      return [partialUsdc ? `${label} from decoded USDC transfers (partial)` : label, amountText(amount, !card)];
    }),
    [card ? "Network fee" : copy.label.networkFee, amountText(data.fees.amount)],
  ];
  const approvalLines = [
    ...(usdcCoverage?.approvals === false ? ["USDC approval coverage is incomplete."] : []),
    ...data.events.flatMap(event => event.kind === "swap" ? [] : [
      `${copy.label.approvedAmount}: ${amountText(event.amount, !card)}. ${copy.label.spender}: ${card ? spenderName(data.block.chainId, event.spender) ?? event.spender : event.spender}.`,
      event.kind === "permit2_approval" ? recordedApprovalExpiry(event.expiration, card) : card ? "No automatic expiry." : copy.scope.approvalNoExpiry,
    ]),
  ];
  result.push(
    card ? {
      title: "Amounts and fees",
      tableLabel: "Transaction amounts and fees",
      fields: [...nativeAmounts, ...receiptAmounts],
      lines: [...transferLimitations, ...approvalLines],
    } : {title: copy.label.accountAndFees, lines: [
      ...paymentDetails, ...paymentLimitation, ...transferLimitations,
      ...receiptAmounts.map(([label, value]) => `${label}: ${value}.`), ...approvalLines,
    ]},
    {title: card ? "Verification" : copy.label.dataLimits, ...(card && {details: true}), lines: [
      ...(compared === undefined ? [] : [compared]),
      ...(card ? [] : [`${copy.label.networkConfirmation}: ${copy.finality[proof?.claim.finality.status ?? "unavailable"]}.`]),
      ...(card ? [] : [...proofLines, ...transferEvidence]),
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
    {title: copy.label.transactionDetails, details: true, ...(card && {fields: detailsFields}), lines: [
      ...(card ? [...paymentDetails, ...paymentLimitation, ...proofLines, ...transferEvidence,
        ...data.movements.flatMap(({direction, amount}) => isDisplayableReceiptAmount(amount) ? [] :
          [`${direction === "sent" ? copy.label.sent : copy.label.received}: ${amountText(amount)}.`]),
        ...data.events.flatMap(event => event.kind === "swap" ? [] : [`${copy.label.spender}: ${event.spender}.`,
          ...(isDisplayableReceiptAmount(event.amount) ? [] : [`${copy.label.approvedAmount}: ${amountText(event.amount)}.`]),
          ...(event.kind === "permit2_approval" ? [recordedApprovalExpiry(event.expiration)] : [])])] : []),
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
