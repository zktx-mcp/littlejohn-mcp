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
  } else if (terms.route === "direct") {
    if (leg.from === manager && leg.to === expected.recipient) return "direct_payout";
  } else {
    if (leg.from === manager && leg.to === router) return "release";
    if (leg.from === router && leg.to === expected.recipient) return "payout";
  }
  return "other";
};

export const compareNativeSwap = (expected: Swap, facts: NativeSwapReceipt,
  delta: z.infer<typeof poolSwapDeltaSchema> | undefined, tokenPaid: bigint, tokenReceived: bigint) => {
  if (!facts.transfers || !delta) return "unavailable";
  let settlement = 0n, refund = 0n, released = 0n, received = 0n;
  for (const leg of facts.transfers.transfers) {
    const wei = BigInt(leg.wei);
    switch (nativeTransferRole(expected, facts.terms, leg)) {
      case "settlement": settlement += wei; break;
      case "refund": refund += wei; break;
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
  if (facts.terms.kind === "prepaid") {
    if (settlement === 0n || settlement !== -BigInt(delta.amount0) || tokenReceived !== BigInt(delta.amount1) ||
        BigInt(facts.value) !== settlement + refund) return "mismatched";
    return swapAmountsMatch(expected, settlement, tokenReceived) ? "matched" : "mismatched";
  }
  if (facts.value !== "0" || released === 0n || released !== BigInt(delta.amount0) ||
      tokenPaid !== -BigInt(delta.amount1) || received !== released) return "mismatched";
  return swapAmountsMatch(expected, tokenPaid, received) ? "matched" : "mismatched";
};

export const swapAmountsMatch = (swap: Swap, paid: bigint, received: bigint): boolean =>
  (swap.input.relation === "equal" ? paid === BigInt(swap.input.amount) : paid >= 0n && paid <= BigInt(swap.input.amount)) &&
  (swap.output.relation === "equal" ? received === BigInt(swap.output.amount) : received >= BigInt(swap.output.amount));
