import { z } from "zod";
import {deepFreezeValue, hash32Schema, jsonObject, utcTimestampSchema} from "../../core/client.js";
import {evmAddressSchema} from "../../evm/identities.js";
import {uint256DecimalSchema} from "../../evm/amounts.js";
import { ethereumExchangeIntentSchema, resolvedExchangeIntentSchema, type EthereumExchangeIntent, type ResolvedExchangeIntent } from "../../review/exchange.js";
import {ethereumUsdc} from "../../registry/client.js";
import {uniswapV4QuotedAmountSchema} from "./values.js";
import { getUniswapV4PoolCandidate } from "./catalog.js";
import { ethereumEthUsdcPool, ethereumV4Execution, uniswapV4ContractAddresses } from "./deployment.js";
import type { UniswapV4TransactionKind } from "./evm.js";

const approval = {
  token: evmAddressSchema, spender: evmAddressSchema, allowance: uint256DecimalSchema,
} as const;
export const uniswapV4ExpectedEffectSchema = z.discriminatedUnion("kind", [
  jsonObject({
    kind: z.literal("swap"), router: evmAddressSchema, poolId: hash32Schema,
    basis: z.enum(["sent", "received"]),
    payer: evmAddressSchema, recipient: evmAddressSchema,
    tokenIn: evmAddressSchema, tokenOut: evmAddressSchema,
    input: jsonObject({ relation: z.enum(["equal", "at_most"]), amount: uint256DecimalSchema }).strict(),
    output: jsonObject({ relation: z.enum(["equal", "at_least"]), amount: uint256DecimalSchema }).strict(),
    deadline: utcTimestampSchema,
  }).strict(),
  jsonObject({ kind: z.literal("erc20_approval"), ...approval, expiration: z.literal("none") }).strict(),
  jsonObject({ kind: z.literal("permit2_approval"), ...approval, expiration: utcTimestampSchema }).strict(),
]);
export type UniswapV4ExpectedEffect = z.infer<typeof uniswapV4ExpectedEffectSchema>;

export const isEthereumV4Approval = (
  effect: UniswapV4ExpectedEffect | null,
): effect is Exclude<UniswapV4ExpectedEffect, {kind: "swap"}> =>
  effect !== null && effect.kind !== "swap" && effect.token === ethereumUsdc.address &&
  effect.spender === (effect.kind === "erc20_approval" ? ethereumV4Execution.permit2 : ethereumV4Execution.router);

export const describeUniswapV4ExpectedEffect = (
  intentInput: ResolvedExchangeIntent,
  kind: UniswapV4TransactionKind,
): UniswapV4ExpectedEffect => {
  const intent = resolvedExchangeIntentSchema.parse(intentInput);
  const pool = getUniswapV4PoolCandidate(intent.poolId);
  if (pool.stockTokenAddress !== intent.stockTokenAddress) throw new TypeError("Exchange effect has a different pool asset.");
  return deepFreezeValue(uniswapV4ExpectedEffectSchema.parse(kind === "swap" ? {
    kind, router: uniswapV4ContractAddresses.router, poolId: intent.poolId,
    basis: intent.basis,
    payer: intent.account.address, recipient: intent.account.address,
    tokenIn: intent.input.token, tokenOut: intent.output.token,
    input: { relation: intent.inputRelation, amount: intent.input.raw },
    output: { relation: intent.outputRelation, amount: intent.output.raw },
    deadline: intent.deadline,
  } : {
    kind, token: intent.input.token, allowance: intent.input.raw,
    spender: kind === "erc20_approval" ? uniswapV4ContractAddresses.permit2 : uniswapV4ContractAddresses.router,
    expiration: kind === "erc20_approval" ? "none" : intent.deadline,
  }));
};

export function describeEthereumV4Effect(input: EthereumExchangeIntent, kind: UniswapV4TransactionKind): UniswapV4ExpectedEffect {
  const intent = ethereumExchangeIntentSchema.parse(input);
  if (intent.poolId !== ethereumEthUsdcPool.poolId || (kind !== "swap" && intent.input.token !== ethereumUsdc.address)) {
    throw new TypeError("Ethereum execution differs from the verified ETH/USDC market.");
  }
  uniswapV4QuotedAmountSchema.parse(intent.input.raw);
  uniswapV4QuotedAmountSchema.parse(intent.output.raw);
  return deepFreezeValue(uniswapV4ExpectedEffectSchema.parse(kind === "swap" ? {
    kind, router:ethereumV4Execution.router, poolId:ethereumEthUsdcPool.poolId,
    basis:intent.basis, payer:intent.account.address, recipient:intent.account.address,
    tokenIn:intent.input.token, tokenOut:intent.output.token,
    input:{relation:intent.inputRelation, amount:intent.input.raw},
    output:{relation:intent.outputRelation, amount:intent.output.raw}, deadline:intent.deadline,
  } : {
    kind, token:ethereumUsdc.address, allowance:intent.input.raw,
    spender:kind === "erc20_approval" ? ethereumV4Execution.permit2 : ethereumV4Execution.router,
    expiration:kind === "erc20_approval" ? "none" : intent.deadline,
  }));
}
