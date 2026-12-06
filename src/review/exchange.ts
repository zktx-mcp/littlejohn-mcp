import { z } from "zod";

import {addressTargetSchema} from "../evm/address-target.js";
import {canonicalJsonStringify, canonicalSha256, captureCanonicalJson, deepFreezeValue, hash32Schema, jsonObject, parseHash32, utcTimestampSchema, utf8ByteLength, type CanonicalJson, type Hash32} from "../core/client.js";
import {evmAccountIdentitySchema, evmAddressSchema, type EvmAccountIdentity, type EvmAddress} from "../evm/identities.js";
import {evmAddressInputSchema} from "../evm/address-input.js";
import {humanTokenAmountSchema, maximumTokenDecimals, canonicalUnsignedDecimalMaximumPattern, parseHumanTokenAmount, TokenAmountInputError, uint256DecimalSchema} from "../evm/amounts.js";
import { ethereumMainnetId, ethereumUsdc, ethereumUsdcDecimals, nativeAssetUnitDefinition, productChainId, productUsdgAsset } from "../registry/client.js";

import { requestReviewLimits } from "./request-limits.js";
import { uniswapV4ProtocolId } from "../protocols/uniswap-v4/client.js";
import { nativeV4Currency } from "../protocols/uniswap-v4/identity.js";

export const feeCapsSchema = jsonObject({
  maxFeePerGas: uint256DecimalSchema.describe("Maximum native wei per gas."),
  maxPriorityFeePerGas: uint256DecimalSchema.describe("Maximum priority fee in native wei per gas."),
}).strict().superRefine((fees, context) => {
  if (BigInt(fees.maxPriorityFeePerGas) > BigInt(fees.maxFeePerGas)) {
    context.addIssue({ code: "custom", message: "Priority fee exceeds the maximum gas fee." });
  }
});

export const assertHigherReplacementFees = (previous: z.infer<typeof feeCapsSchema>, current: z.infer<typeof feeCapsSchema>): void => {
  const oldFees = feeCapsSchema.parse(previous);
  const newFees = feeCapsSchema.parse(current);
  if (BigInt(newFees.maxFeePerGas) < BigInt(oldFees.maxFeePerGas) ||
      BigInt(newFees.maxPriorityFeePerGas) < BigInt(oldFees.maxPriorityFeePerGas) ||
      (newFees.maxFeePerGas === oldFees.maxFeePerGas && newFees.maxPriorityFeePerGas === oldFees.maxPriorityFeePerGas)) {
    throw new TypeError("Replacement fees must increase without reducing either cap.");
  }
};

const inputConditions = jsonObject({
  basis: z.literal("sent"),
  inputRelation: z.enum(["equal", "at_most"]),
  inputAmount: humanTokenAmountSchema,
  outputRelation: z.enum(["equal", "at_least"]),
  outputAmount: humanTokenAmountSchema,
}).strict();
const outputConditions = inputConditions.extend({ basis: z.literal("received") }).strict();

export const exchangeRequestSchema = jsonObject({
  chainId: z.literal(productChainId).optional(),
  account: addressTargetSchema,
  stockTokenAddress: evmAddressInputSchema,
  direction: z.enum(["buy", "sell"]),
  poolId: hash32Schema,
  conditions: z.discriminatedUnion("basis", [inputConditions, outputConditions]),
  fees: feeCapsSchema,
  gasLimit: uint256DecimalSchema.refine((value) => value !== "0").optional(),
  replaces: hash32Schema.optional(),
  deadline: utcTimestampSchema.refine(
    (value) => Date.parse(value) >= 0 && value.endsWith(".000Z"),
    "Exchange execution deadline must be a nonnegative whole-second instant.",
  ),
}).strict();
export type ExchangeRequest = z.infer<typeof exchangeRequestSchema>;

const validExchangeAmounts = (
  conditions: Pick<ExchangeRequest["conditions"], "basis" | "outputRelation">, inputRaw: string, outputRaw: string,
): boolean => inputRaw !== "0" && (outputRaw !== "0" || (conditions.basis === "sent" && conditions.outputRelation === "at_least"));

function resolveExchangeAmounts(
  conditions: ExchangeRequest["conditions"],
  inputUnit: { token: EvmAddress; decimals: string },
  outputUnit: { token: EvmAddress; decimals: string },
) {
  const inputRaw = parseHumanTokenAmount(conditions.inputAmount, inputUnit.decimals);
  const outputRaw = parseHumanTokenAmount(conditions.outputAmount, outputUnit.decimals);
  if (!validExchangeAmounts(conditions, inputRaw, outputRaw)) throw new TokenAmountInputError("Exchange amount must be positive for the selected condition.");
  return {
    input: {...inputUnit, human: conditions.inputAmount, raw: inputRaw},
    output: {...outputUnit, human: conditions.outputAmount, raw: outputRaw},
  };
}

export const feeReplacementRequestSchema = jsonObject({
  chainId: z.enum([productChainId, ethereumMainnetId]).optional(),
  kind: z.literal("replace_fees"), account: addressTargetSchema,
  transactionHash: hash32Schema, fees: feeCapsSchema,
}).strict();
export type FeeReplacementRequest = z.infer<typeof feeReplacementRequestSchema>;

export const ethereumExchangeRequestSchema = exchangeRequestSchema.omit({stockTokenAddress: true}).extend({
  chainId: z.literal(ethereumMainnetId),
});
export const exchangeCommandSchema = z.union([exchangeRequestSchema, ethereumExchangeRequestSchema, feeReplacementRequestSchema]);
export type ExchangeCommand = z.infer<typeof exchangeCommandSchema>;

export const exchangeRequestAction = (command: ExchangeCommand) => "kind" in command ? command.kind : "swap" as const;

export const replacementTarget = (command: ExchangeCommand) =>
  "kind" in command ? command.transactionHash : command.replaces;

export const exchangeRequestContext = (command: ExchangeCommand) => ({
  requestedChainId: command.chainId ?? productChainId,
  requestedAction: exchangeRequestAction(command),
});
export const parseExchangeRequest = (input: unknown): ExchangeRequest => {
  const value = captureCanonicalJson(input);
  if (utf8ByteLength(canonicalJsonStringify(value)) > requestReviewLimits.reviewUtf8Bytes) {
    throw new TypeError("Exchange request exceeds its input envelope.");
  }
  return deepFreezeValue(exchangeRequestSchema.parse(value));
};

const tokenDecimalsSchema = z.string().regex(new RegExp(
  canonicalUnsignedDecimalMaximumPattern(maximumTokenDecimals), "u",
));
const exchangeQuantitySchema = jsonObject({
  token: evmAddressSchema,
  decimals: tokenDecimalsSchema,
  human: humanTokenAmountSchema,
  raw: uint256DecimalSchema,
}).strict().superRefine((amount, context) => {
  try {
    if (parseHumanTokenAmount(amount.human, amount.decimals) === amount.raw) return;
  } catch { /* The owning input issue is reported below. */ }
  context.addIssue({ code: "custom", message: "Exchange quantity is not the exact token amount." });
});

const exchangeIntentFields = {
  account: evmAccountIdentitySchema,
  direction: z.enum(["buy", "sell"]),
  protocolId: z.literal(uniswapV4ProtocolId),
  poolId: hash32Schema,
  basis: z.enum(["sent", "received"]),
  inputRelation: z.enum(["equal", "at_most"]),
  outputRelation: z.enum(["equal", "at_least"]),
  input: exchangeQuantitySchema,
  output: exchangeQuantitySchema,
  fees: feeCapsSchema,
  replaces: hash32Schema.optional(),
  deadline: utcTimestampSchema,
};
export const resolvedExchangeIntentSchema = jsonObject({
  chainId: z.literal(productChainId), stockTokenAddress: evmAddressSchema, ...exchangeIntentFields,
}).strict().superRefine((intent, context) => {
  const inputToken = intent.direction === "buy" ? productUsdgAsset.address : intent.stockTokenAddress;
  const outputToken = intent.direction === "buy" ? intent.stockTokenAddress : productUsdgAsset.address;
  if (intent.account.chainId !== productChainId || intent.stockTokenAddress === productUsdgAsset.address ||
      intent.input.token !== inputToken || intent.output.token !== outputToken ||
      !validExchangeAmounts(intent, intent.input.raw, intent.output.raw)) {
    context.addIssue({ code: "custom", message: "Exchange account, direction or token identity is inconsistent." });
  }
});
export type ResolvedExchangeIntent = z.infer<typeof resolvedExchangeIntentSchema>;

const ethereumAsset = (direction: "buy" | "sell", side: "input" | "output") =>
  (direction === "sell") === (side === "input")
    ? { token: nativeV4Currency, decimals: nativeAssetUnitDefinition.decimals }
    : { token: ethereumUsdc.address, decimals: String(ethereumUsdcDecimals) };

export const ethereumExchangeIntentSchema = jsonObject({
  chainId: z.literal(ethereumMainnetId), ...exchangeIntentFields,
}).strict().superRefine((intent, context) => {
  if (intent.account.chainId !== ethereumMainnetId ||
      intent.inputRelation !== (intent.basis === "sent" ? "equal" : "at_most") ||
      intent.outputRelation !== (intent.basis === "sent" ? "at_least" : "equal") ||
      !validExchangeAmounts(intent, intent.input.raw, intent.output.raw) ||
      (["input", "output"] as const).some((side) => {
        const expected = ethereumAsset(intent.direction, side);
        return intent[side].token !== expected.token || intent[side].decimals !== expected.decimals;
      })) context.addIssue({code: "custom", message: "Ethereum exchange differs from its admitted market or quantity conditions."});
});
export type EthereumExchangeIntent = z.infer<typeof ethereumExchangeIntentSchema>;

export function resolveEthereumExchangeIntent(raw: unknown, account: EvmAccountIdentity): EthereumExchangeIntent {
  const request = ethereumExchangeRequestSchema.parse(raw);
  if (request.account.kind === "address" && request.account.address !== account.address) {
    throw new TypeError("Resolved account differs from the selected account.");
  }
  return deepFreezeValue(ethereumExchangeIntentSchema.parse({
    chainId: request.chainId, account, direction: request.direction, protocolId: uniswapV4ProtocolId,
    poolId: request.poolId, basis: request.conditions.basis, inputRelation: request.conditions.inputRelation,
    outputRelation: request.conditions.outputRelation, fees: request.fees, deadline: request.deadline,
    ...resolveExchangeAmounts(request.conditions, ethereumAsset(request.direction, "input"), ethereumAsset(request.direction, "output")),
    ...(request.replaces === undefined ? {} : {replaces: request.replaces}),
  }));
}

export const resolveExchangeIntent = (input: {
  readonly request: ExchangeRequest;
  readonly account: EvmAccountIdentity;
  readonly inputDecimals: string;
  readonly outputDecimals: string;
}): ResolvedExchangeIntent => {
  const request = parseExchangeRequest(input.request);
  const account = evmAccountIdentitySchema.parse(input.account);
  if (request.account.kind === "address" && request.account.address !== account.address) {
    throw new TypeError("Resolved account differs from the selected account.");
  }
  const inputToken = request.direction === "buy" ? productUsdgAsset.address : request.stockTokenAddress;
  const outputToken = request.direction === "buy" ? request.stockTokenAddress : productUsdgAsset.address;
  return deepFreezeValue(resolvedExchangeIntentSchema.parse({
    chainId: productChainId,
    account,
    stockTokenAddress: request.stockTokenAddress,
    direction: request.direction,
    protocolId: uniswapV4ProtocolId,
    poolId: request.poolId,
    basis: request.conditions.basis,
    inputRelation: request.conditions.inputRelation,
    outputRelation: request.conditions.outputRelation,
    ...resolveExchangeAmounts(request.conditions, {token: inputToken, decimals: input.inputDecimals}, {token: outputToken, decimals: input.outputDecimals}),
    fees: request.fees,
    ...(request.replaces === undefined ? {} : { replaces: request.replaces }),
    deadline: request.deadline,
  }));
};

export const exchangeIntentCommitment = (input: unknown): Hash32 => {
  const intent = resolvedExchangeIntentSchema.parse(captureCanonicalJson(input));
  return parseHash32(`0x${canonicalSha256({
    digestKind: "exchange_intent", digestVersion: "1", intent: intent as unknown as CanonicalJson,
  })}`);
};
