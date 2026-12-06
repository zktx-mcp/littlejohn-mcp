import {z} from "zod";
import {hash32Schema, jsonObject} from "../core/client.js";
import {uint256DecimalSchema} from "../evm/amounts.js";
import {evmAddressSchema} from "../evm/identities.js";
import {chainAnchorSchema} from "../evm/primitives.js";
import type {UniswapV4ExpectedEffect} from "../protocols/uniswap-v4/effects.js";
import {ethereumEthUsdcPool} from "../protocols/uniswap-v4/deployment.js";

type Swap = Extract<UniswapV4ExpectedEffect, {kind: "swap"}>;

export const nativePaymentTermsSchema = z.discriminatedUnion("kind", [
  jsonObject({kind: z.literal("prepaid"), refundRecipient: evmAddressSchema}).strict(),
  jsonObject({kind: z.literal("pool_refund"), refundRecipient: evmAddressSchema}).strict(),
  jsonObject({kind: z.literal("payout"), route: z.enum(["direct", "via_router"])}).strict(),
]);

// Successful internal ETH transfers in execution order, excluding the outer
// value and gas. A null report means the source cannot attest complete coverage.
export const nativeTransferReportSchema = jsonObject({
  block: chainAnchorSchema, transactionHash: hash32Schema,
  transfers: z.array(jsonObject({transferIndex: z.number().int().nonnegative().safe(), from: evmAddressSchema, to: evmAddressSchema,
    wei: uint256DecimalSchema.refine(value => value !== "0")}).strict()),
}).strict().refine(report => report.transfers.every((leg, index) =>
  index === 0 || report.transfers[index - 1]!.transferIndex < leg.transferIndex), "Unordered native transfer positions.");

export const nativeSwapReceiptSchema = jsonObject({
  value: uint256DecimalSchema, terms: nativePaymentTermsSchema,
  transfers: nativeTransferReportSchema.nullable(),
}).strict();
export type NativeSwapReceipt = z.infer<typeof nativeSwapReceiptSchema>;

export const poolSwapDeltaSchema = jsonObject({
  amount0: signedSwapAmount(), amount1: signedSwapAmount(),
}).strict();

function signedSwapAmount() {
  return z.string().refine(value => {
    if (!/^(?:0|-?[1-9][0-9]{0,38})$/u.test(value)) return false;
    const n = BigInt(value);
    return n >= -(1n << 127n) && n < (1n << 127n);
  });
}

type NativeTransfer = NonNullable<NativeSwapReceipt["transfers"]>["transfers"][number];

export const nativeTransferRole = (expected: Swap, terms: NativeSwapReceipt["terms"], leg: NativeTransfer) => {
  const manager = ethereumEthUsdcPool.poolManager;
  const router = expected.router;
  if (terms.kind === "prepaid") {
    if (leg.from === router && leg.to === manager) return "settlement";
    if (leg.from === router && leg.to === terms.refundRecipient) return "refund";
  } else if (terms.kind === "pool_refund") {
    if (leg.from === router && leg.to === manager) return "pool_deposit";
    if (leg.from === manager && leg.to === terms.refundRecipient) return "refund";
  } else if (terms.route === "direct") {
    if (leg.from === manager && leg.to === expected.recipient) return "direct_payout";
  } else {
    if (leg.from === manager && leg.to === router) return "release";
    if (leg.from === router && leg.to === expected.recipient) return "payout";
  }
  return "other";
};

export const compareNativeSwap = (expected: Swap, facts: NativeSwapReceipt,
  delta: z.infer<typeof poolSwapDeltaSchema> | undefined,
  token: { readonly unitAvailable: boolean; readonly netAmount: bigint | undefined }) => {
  const payout = facts.terms.kind === "payout";
  const nativeAmountMatches = payout ? outputAmountMatches : inputAmountMatches;
  const tokenAmountMatches = payout ? inputAmountMatches : outputAmountMatches;
  const accountTokenAmount = token.unitAvailable ? token.netAmount : undefined;
  if (accountTokenAmount !== undefined && !tokenAmountMatches(expected, accountTokenAmount)) return "mismatched";

  const poolNative = delta && (payout ? BigInt(delta.amount0) : -BigInt(delta.amount0));
  if (poolNative !== undefined && (poolNative <= 0n || !nativeAmountMatches(expected, poolNative))) return "mismatched";
  if (delta) {
    const poolToken = payout ? -BigInt(delta.amount1) : BigInt(delta.amount1);
    if (poolToken < 0n || (token.unitAvailable && !tokenAmountMatches(expected, poolToken)) ||
        (accountTokenAmount !== undefined && accountTokenAmount !== poolToken)) return "mismatched";
  }
  const transfers = compareNativeTransfers(expected, facts, poolNative);
  if (transfers !== "matched") return transfers;
  return delta && accountTokenAmount !== undefined ? "matched" : "unavailable";
};

const compareNativeTransfers = (expected: Swap, facts: NativeSwapReceipt, poolNative: bigint | undefined) => {
  const payout = facts.terms.kind === "payout";
  if (payout && facts.value !== "0") return "mismatched";
  if (!facts.transfers) return "unavailable";
  let settlement = 0n, refund = 0n, released = 0n, received = 0n;
  let deposit = 0n;
  for (const leg of facts.transfers.transfers) {
    const wei = BigInt(leg.wei);
    switch (nativeTransferRole(expected, facts.terms, leg)) {
      case "settlement": settlement += wei; break;
      case "pool_deposit":
        if (deposit !== 0n) return "mismatched";
        deposit = wei;
        break;
      case "refund":
        if (facts.terms.kind === "pool_refund" && (deposit === 0n || refund !== 0n)) return "mismatched";
        refund += wei;
        break;
      case "release": released += wei; break;
      case "direct_payout": released += wei; received += wei; break;
      case "payout":
        received += wei;
        // An earlier payment out of Router funds cannot prove a later pool release reached the user.
        if (received > released) return "mismatched";
        break;
      case "other": return "mismatched";
    }
  }
  if (facts.terms.kind === "pool_refund") {
    if (deposit !== BigInt(facts.value) || refund >= deposit ||
        (poolNative !== undefined && deposit !== poolNative + refund)) return "mismatched";
  }
  if (facts.terms.kind === "prepaid") {
    if (settlement === 0n || BigInt(facts.value) !== settlement + refund ||
        !inputAmountMatches(expected, settlement) || (poolNative !== undefined && settlement !== poolNative)) return "mismatched";
  }
  if (payout && (released === 0n || received !== released || !outputAmountMatches(expected, received) ||
      (poolNative !== undefined && released !== poolNative))) return "mismatched";
  return "matched";
};

export const verifiedNativeSwapAmount = (expected: Swap, facts: NativeSwapReceipt,
  delta: z.infer<typeof poolSwapDeltaSchema> | undefined): bigint | undefined => {
  if (delta === undefined) return undefined;
  const payout = facts.terms.kind === "payout";
  const amount = payout ? BigInt(delta.amount0) : -BigInt(delta.amount0);
  const amountMatches = payout ? outputAmountMatches : inputAmountMatches;
  return amount > 0n && amountMatches(expected, amount) && compareNativeTransfers(expected, facts, amount) === "matched"
    ? amount : undefined;
};

const inputAmountMatches = (swap: Swap, paid: bigint): boolean =>
  swap.input.relation === "equal" ? paid === BigInt(swap.input.amount) : paid >= 0n && paid <= BigInt(swap.input.amount);
const outputAmountMatches = (swap: Swap, received: bigint): boolean =>
  swap.output.relation === "equal" ? received === BigInt(swap.output.amount) : received >= BigInt(swap.output.amount);

export const swapAmountsMatch = (swap: Swap, paid: bigint, received: bigint): boolean =>
  inputAmountMatches(swap, paid) && outputAmountMatches(swap, received);
