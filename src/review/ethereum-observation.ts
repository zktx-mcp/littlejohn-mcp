import {z} from "zod";
import {addUtcMilliseconds, canonicalSha256, captureCanonicalJson, hash32Schema, jsonObject, operationIdSchema, parseHash32, utcTimestampSchema} from "../core/client.js";
import {chainAnchorSchema} from "../evm/primitives.js";
import {evmAccountIdentitySchema, evmAddressSchema} from "../evm/identities.js";
import {uint256DecimalSchema} from "../evm/amounts.js";
import {ethereumMainnetId, ethereumUsdc, ethereumUsdcDecimals, nativeAssetUnitDefinition} from "../registry/client.js";
import {contractRuntimeCodeIdentitySchema} from "../intelligence/analysis-contract.js";
import {ethereumEthUsdcPool, ethereumV4Execution} from "../protocols/uniswap-v4/deployment.js";
import {describeEthereumV4Effect, isEthereumV4Approval, uniswapV4ExpectedEffectSchema} from "../protocols/uniswap-v4/effects.js";
import {nativeV4Currency, deriveUniswapV4PoolId, uniswapV4PoolKeySchema} from "../protocols/uniswap-v4/identity.js";
import {uniswapV4PermitAllowanceSchema, uniswapV4Slot0Schema} from "../protocols/uniswap-v4/values.js";
import {assertHigherReplacementFees, ethereumExchangeIntentSchema, feeCapsSchema, type EthereumExchangeIntent} from "./exchange.js";
import {exchangeConnectionSchema, exchangeObservationStateSchema, exchangeQuoteSatisfiesConditions,
  exchangeTransactionKindSchema, requiredExchangeTransactionKind} from "./observation.js";
import {pendingReplacementSchema} from "./pending-contract.js";
import {requestReviewLimits} from "./request-limits.js";

export const ethereumExecutionFactsSchema = jsonObject({
  router: contractRuntimeCodeIdentitySchema, permit2: contractRuntimeCodeIdentitySchema,
  quoter: contractRuntimeCodeIdentitySchema, poolManager: contractRuntimeCodeIdentitySchema,
  stateView: contractRuntimeCodeIdentitySchema, usdc: contractRuntimeCodeIdentitySchema,
  usdcImplementation: contractRuntimeCodeIdentitySchema,
  implementation: evmAddressSchema, administrator: evmAddressSchema,
  decimals: z.literal(String(ethereumUsdcDecimals)), paused: z.literal(false), accountBlacklisted: z.literal(false),
}).strict().superRefine((facts, ctx) => {
  if (facts.implementation !== ethereumV4Execution.usdcImplementation ||
      facts.administrator === nativeV4Currency || facts.administrator === ethereumUsdc.address ||
      facts.administrator === facts.implementation ||
      Object.entries(ethereumV4Execution.codes).some(([role, code]) => {
        const observed = facts[role as keyof typeof ethereumV4Execution.codes];
        return observed.codeHash !== code.codeHash || observed.byteLength !== code.byteLength;
      })) ctx.addIssue({code:"custom",message:"Ethereum execution code or control differs from the qualified deployment."});
});

export const ethereumExchangeStateSchema = exchangeObservationStateSchema.omit({outputBalance:true,erc20Allowance:true,permit2:true,slot0:true}).extend({
  outputBalance:uint256DecimalSchema.optional(), erc20Allowance:uint256DecimalSchema.optional(), permit2:uniswapV4PermitAllowanceSchema.optional(), slot0:uniswapV4Slot0Schema.optional(),
}).strict();
const common = {
  operationId:operationIdSchema, createdAt:utcTimestampSchema, actionExpiresAt:utcTimestampSchema,
  block:chainAnchorSchema, connection:exchangeConnectionSchema, kind:exchangeTransactionKindSchema,
  official:z.null(),
  deployment:ethereumExecutionFactsSchema, nativeValue:uint256DecimalSchema,
  state:ethereumExchangeStateSchema,
  gasLimit:uint256DecimalSchema.refine(value=>value!=="0"),
  walletRequestCommitment:hash32Schema, simulation:z.literal("returned"),
};
const swap = jsonObject({...common, intent:ethereumExchangeIntentSchema,pool:uniswapV4PoolKeySchema,
  quote:jsonObject({amount:uint256DecimalSchema,quoteGasEstimate:uint256DecimalSchema}).strict(),
  gasLimitSource:z.enum(["estimate","user"]), predecessor:pendingReplacementSchema.optional(),
}).strict();
const replacement = jsonObject({...common,intent:jsonObject({
  kind:z.literal("replace_fees"), account:evmAccountIdentitySchema, transactionHash:hash32Schema, fees:feeCapsSchema,
}).strict(), replacement:pendingReplacementSchema, conditions:uniswapV4ExpectedEffectSchema,
  tokenUnits:z.array(jsonObject({asset:jsonObject({kind:z.enum(["native","erc20"]),chainId:z.literal(ethereumMainnetId),address:evmAddressSchema}).strict(),
    decimals:z.string(),block:chainAnchorSchema}).strict()).min(1).max(2),
}).strict();
const unsigned = z.union([swap,replacement]);
type UnsignedObservation = z.infer<typeof unsigned>;
const same = (a: unknown,b: unknown) => canonicalSha256(captureCanonicalJson(a))===canonicalSha256(captureCanonicalJson(b));
export function ethereumExchangeSemanticCommitment(data: UnsignedObservation) {
  return parseHash32("0x"+canonicalSha256(captureCanonicalJson({digestKind:"ethereum_exchange_semantic", digestVersion:"1", observation:data})));
}
export const canFundEthereumSwap = (intent: EthereumExchangeIntent, inputBalance: string): boolean =>
  BigInt(inputBalance) >= BigInt(intent.input.raw);

const validEffect = (effect: z.infer<typeof uniswapV4ExpectedEffectSchema>, data: UnsignedObservation) => {
  const sender=data.intent.account.address;
  if (effect.kind!=="swap") {
    return isEthereumV4Approval(effect) && data.nativeValue==="0";
  }
  return effect.router===ethereumV4Execution.router && effect.poolId===ethereumEthUsdcPool.poolId &&
    effect.payer===sender && effect.recipient===sender &&
    ((effect.tokenIn===nativeV4Currency && effect.tokenOut===ethereumUsdc.address && data.nativeValue===effect.input.amount) ||
      (effect.tokenIn===ethereumUsdc.address && effect.tokenOut===nativeV4Currency && data.nativeValue==="0"));
};
export const ethereumExchangeObservationSchema = z.union([
  swap.extend({semanticCommitment:hash32Schema}).strict(),
  replacement.extend({semanticCommitment:hash32Schema}).strict(),
]).superRefine((value, ctx) => {
  const {semanticCommitment,...data}=value;
  const invalid=()=>ctx.addIssue({code:"custom",message:"Ethereum exchange observation differs from its admitted request or execution conditions."});
  try {
    const fee=BigInt(data.gasLimit)*BigInt(data.intent.fees.maxFeePerGas);
    const effect=ethereumObservationExpectedEffect(data);
    const expiresAt = [
      addUtcMilliseconds(data.createdAt,requestReviewLimits.reviewLifetimeMilliseconds),data.connection.expiresAt,
      ...("replacement" in data
        ? effect.kind==="swap" ? [effect.deadline] : effect.kind==="permit2_approval" ? [effect.expiration] : []
        : [data.intent.deadline]),
    ].sort()[0];
    if (data.block.chainId!==ethereumMainnetId || data.intent.account.chainId!==ethereumMainnetId ||
        !same(data.connection.account,data.intent.account) ||
        data.actionExpiresAt<=data.createdAt || data.actionExpiresAt!==expiresAt ||
        BigInt(data.state.nativeBalance)<BigInt(data.nativeValue)+fee ||
        BigInt(data.state.pendingNonce)<BigInt(data.state.confirmedNonce) ||
        effect.kind!==data.kind || !validEffect(effect,data) ||
        ((effect.kind === "swap" && effect.tokenIn === nativeV4Currency)
          ? data.state.erc20Allowance !== undefined || data.state.permit2 !== undefined
          : data.state.erc20Allowance === undefined || data.state.permit2 === undefined) ||
        semanticCommitment!==ethereumExchangeSemanticCommitment(data)) invalid();
    const predecessor = "replacement" in data ? data.replacement : data.predecessor;
    if (predecessor) assertHigherReplacementFees(predecessor.fees, data.intent.fees);
    const hasOutputAsset = !("replacement" in data) || effect.kind === "swap";
    if (hasOutputAsset !== (data.state.outputBalance !== undefined)) invalid();
    if ("replacement" in data) {
      const tokens=effect.kind==="swap" ? [effect.tokenIn,effect.tokenOut] : [effect.token];
      if (data.intent.transactionHash!==data.replacement.transactionHash || data.state.confirmedNonce!==data.replacement.nonce ||
          data.gasLimit!==data.replacement.gasLimit ||
          tokens.length!==data.tokenUnits.length ||
          data.tokenUnits.some((entry,i)=>entry.asset.address!==tokens[i] || !same(entry.block,data.block) ||
            (entry.asset.address===nativeV4Currency
              ? entry.asset.kind!=="native" || entry.decimals!==nativeAssetUnitDefinition.decimals
              : entry.asset.kind!=="erc20" || entry.decimals!==String(ethereumUsdcDecimals)))) invalid();
    } else if (deriveUniswapV4PoolId(data.pool)!==ethereumEthUsdcPool.poolId || !data.state.slot0 || data.state.slot0.sqrtPriceX96==="0" ||
        !canFundEthereumSwap(data.intent,data.state.inputBalance) || !exchangeQuoteSatisfiesConditions(data.intent,data.quote) ||
        data.kind!==ethereumRequiredTransactionKind(data.intent,data.state) ||
        (data.intent.replaces===undefined ? data.predecessor!==undefined || data.state.pendingNonce!==data.state.confirmedNonce
          : data.predecessor?.transactionHash!==data.intent.replaces || data.predecessor.nonce!==data.state.confirmedNonce)) invalid();
  } catch { invalid(); }
});

export type EthereumTransactionObservation = z.infer<typeof ethereumExchangeObservationSchema>;
export function ethereumObservationExpectedEffect(data: UnsignedObservation) {
  return "replacement" in data ? data.conditions : describeEthereumV4Effect(data.intent,data.kind);
}

export function ethereumRequiredTransactionKind(intent: EthereumExchangeIntent, state: z.infer<typeof ethereumExchangeStateSchema>) {
  if (intent.input.token===nativeV4Currency) return "swap" as const;
  if (state.erc20Allowance===undefined || state.permit2===undefined) throw new TypeError("Ethereum USDC allowance evidence is missing.");
  return requiredExchangeTransactionKind(intent,{erc20Allowance:state.erc20Allowance,permit2:state.permit2});
}
