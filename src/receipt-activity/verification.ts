import {ethereumMainnetId, ethereumUsdc, productChainId} from "../registry/client.js";
import {ethereumEthUsdcPool, ethereumV4Execution} from "../protocols/uniswap-v4/deployment.js";
import {isEthereumV4Approval} from "../protocols/uniswap-v4/effects.js";
import {compareNativeSwap, swapAmountsMatch} from "./native-swap.js";
import type { IncludedReceiptData } from "./data.js";
import {isAdmittedReceiptUnit, isQualifiedUsdcUnit, qualifiedReceiptLogFacts} from "./qualified-observations.js";

export function usesQualifiedEthereumReceipt(value: Pick<IncludedReceiptData, "block" | "conditions" | "nativeSwap">): boolean {
  if (value.block.chainId !== ethereumMainnetId) return false;
  const effect = value.conditions;
  return isEthereumV4Approval(effect) || (effect?.kind === "swap" && value.nativeSwap !== undefined &&
    effect.router === ethereumV4Execution.router && effect.poolId === ethereumEthUsdcPool.poolId);
}

type Comparison = IncludedReceiptData["effectComparison"];
type Expected = NonNullable<IncludedReceiptData["conditions"]>;

export function usesObservedSwapOrApproval(value: Pick<IncludedReceiptData, "block" | "execution" | "conditions">): boolean {
  return value.block.chainId === productChainId && value.execution === "success" && value.conditions !== null;
}

function tokenDelta(value: IncludedReceiptData, token: string, direction: "sent" | "received"): bigint {
  return value.movements.reduce((sum, entry) => entry.amount.asset.kind === "erc20" && entry.amount.asset.address === token
    ? sum + (entry.direction === direction ? BigInt(entry.amount.raw) : -BigInt(entry.amount.raw)) : sum, 0n);
}

function approvalIdentityMatches(approval: Exclude<IncludedReceiptData["events"][number], {kind:"swap"}>,
  expected: Exclude<Expected, {kind:"swap"}>, sender: IncludedReceiptData["actualSender"]) {
  return approval.kind === expected.kind && approval.owner === sender && approval.spender === expected.spender &&
    approval.amount.asset.kind === "erc20" && approval.amount.asset.address === expected.token &&
    (approval.kind !== "permit2_approval" || expected.kind !== "permit2_approval" ||
      BigInt(approval.expiration) * 1_000n === BigInt(Date.parse(expected.expiration)));
}

function compareQualifiedEffects(value: IncludedReceiptData, expected: Expected,
  evidence: ReturnType<typeof qualifiedReceiptLogFacts>, additionalTokenEffects: boolean): Comparison {
  if (!value.positionedLogs || !value.tokenUnitReads) return "unavailable";
  const usdcUnit = value.tokenUnitReads.find(entry => entry.asset.address === ethereumUsdc.address);
  const unitAvailable = isAdmittedReceiptUnit(usdcUnit);
  const complete = evidence.eventCoverage === "complete" && unitAvailable && value.metadataComplete &&
    value.postState.every(entry => entry.status === "observed");
  if (value.actualSender !== value.account.address || additionalTokenEffects) return "mismatched";
  if (expected.kind === "swap") {
    const swaps = value.events.filter(entry => entry.kind === "swap");
    if (swaps.some(swap => swap.poolId !== expected.poolId || swap.sender !== expected.router) ||
        swaps.length > 1 || (evidence.swapCoverage && swaps.length === 0)) return "mismatched";
    if (!value.nativeSwap) return "unavailable";
    const tokenDirection = value.nativeSwap.terms.kind === "payout" ? "sent" : "received";
    const native = compareNativeSwap(expected, value.nativeSwap, swaps[0]?.poolDelta, {
      unitAvailable,
      netAmount: evidence.incompleteTransferAssets.has(ethereumUsdc.address)
        ? undefined : tokenDelta(value, ethereumUsdc.address, tokenDirection),
    });
    if (native === "mismatched") return native;
    return complete && native === "matched" ? "matched" : "unavailable";
  }

  const approvals = value.events.filter(entry => entry.kind !== "swap");
  const approvalCoverage = expected.kind === "erc20_approval" ? evidence.erc20ApprovalCoverage : evidence.permit2ApprovalCoverage;
  if (value.events.some(entry => entry.kind === "swap") || approvals.length > 1 ||
      (approvalCoverage && approvals.length === 0) || approvals.some(approval =>
        !approvalIdentityMatches(approval, expected, value.actualSender) ||
        (unitAvailable && approval.amount.raw !== expected.allowance))) return "mismatched";
  return complete ? "matched" : "unavailable";
}

export const evaluateReceiptEffects = (value: IncludedReceiptData, proof: "complete_logs" | "decoded_events") => {
  const expected = value.conditions;
  const evidence = value.positionedLogs ? qualifiedReceiptLogFacts(value.positionedLogs, value.actualSender) : undefined;
  const allowed = expected?.kind === "swap" ? [expected.tokenIn, expected.tokenOut] : [];
  const additionalTokenEffects = value.movements.some(entry => entry.amount.asset.kind !== "erc20" ||
    (!allowed.includes(entry.amount.asset.address) && !evidence?.incompleteTransferAssets.has(entry.amount.asset.address)));
  const result = (comparison: "matched" | "mismatched" | "unavailable" | "not_executed") => ({ comparison, additionalTokenEffects });
  if (value.execution === "reverted") return result("not_executed");
  if (value.requestComparison !== "matched" || expected === null) return result("unavailable");
  if (evidence) return result(compareQualifiedEffects(value, expected, evidence, additionalTokenEffects));
  const completeLogs = value.eventCoverage === "complete";
  const completeDetails = value.metadataComplete && value.postState.every(entry => entry.status === "observed") &&
    [...value.movements.map(entry => entry.amount), ...value.events.flatMap(entry => entry.kind === "swap" ? [] : [entry.amount])]
      .every(amount => "decimals" in amount && amount.decimals.status === "available");
  if (proof === "complete_logs" && (!completeLogs || (value.nativeSwap ? !value.nativeSwap.transfers : !completeDetails))) {
    return result("unavailable");
  }
  if (value.actualSender !== value.account.address) return result("mismatched");
  // Under partial coverage, another transfer of the reviewed token can change its net amount.
  if (additionalTokenEffects && (completeLogs || expected.kind === "swap" ||
      value.movements.some(({amount}) => amount.asset.kind !== "erc20" || amount.asset.address !== expected.token))) {
    return result("mismatched");
  }
  if (expected.kind === "swap") {
    const swaps = value.events.filter((entry) => entry.kind === "swap");
    if (swaps.length > 1 || swaps.some(swap => swap.poolId !== expected.poolId || swap.sender !== expected.router)) {
      return result("mismatched");
    }
    if (!completeLogs || (value.nativeSwap ? !value.nativeSwap.transfers : !completeDetails)) return result("unavailable");
    if (swaps.length === 0) return result("mismatched");
    const paid = tokenDelta(value, expected.tokenIn, "sent");
    const received = tokenDelta(value, expected.tokenOut, "received");
    if (value.nativeSwap) {
      const poolDelta = swaps[0]!.poolDelta;
      if (!poolDelta) return result("unavailable");
      const unitsConfirmed = value.postState.every(state => state.status === "observed" && "decimals" in state.balance && state.balance.decimals.status === "available" &&
        isQualifiedUsdcUnit(state.balance.decimals.value));
      const comparison = compareNativeSwap(expected, value.nativeSwap, poolDelta, {
        unitAvailable: unitsConfirmed || value.movements.some(({amount}) => amount.asset.kind === "erc20" &&
          amount.asset.address === ethereumUsdc.address && "decimals" in amount &&
          amount.decimals.status === "available" && isQualifiedUsdcUnit(amount.decimals.value)),
        netAmount: value.nativeSwap.terms.kind === "payout" ? paid : received,
      });
      if (comparison !== "matched") return result(comparison);
      return result(completeDetails && unitsConfirmed ? "matched" : "unavailable");
    }
    return result(swapAmountsMatch(expected, paid, received) ? "matched" : "mismatched");
  }
  const approvals = value.events.filter((entry) => entry.kind !== "swap");
  if (value.events.some((entry) => entry.kind === "swap") || approvals.length > 1 ||
      approvals.some(approval => !approvalIdentityMatches(approval, expected, value.actualSender) ||
        approval.amount.raw !== expected.allowance)) return result("mismatched");
  if (!completeLogs || !completeDetails) return result("unavailable");
  return result(approvals.length === 1 ? "matched" : "mismatched");
};
