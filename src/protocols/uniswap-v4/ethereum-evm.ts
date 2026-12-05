import type { EvmAbiCodec } from "../../chain/index.js";
import {deepFreezeValue, parseHexBytes, parseUtcTimestamp, type HexBytes} from "../../core/index.js";
import {parseEvmAddress, type EvmAddress} from "../../evm/identities.js";
import {keccak256FromUtf8} from "../../evm/keccak256.js";
import {ethereumUsdc} from "../../registry/client.js";
import type { NativeSwapReceipt } from "../../receipt-activity/native-swap.js";
import type {EthereumExchangeIntent} from "../../review/exchange.js";
import {exchangeLimits} from "../../review/limits.js";
import {ethereumEthUsdcPool, ethereumV4Execution} from "./deployment.js";
import {describeEthereumV4Effect, isEthereumV4Approval, uniswapV4ExpectedEffectSchema, type UniswapV4ExpectedEffect} from "./effects.js";
import {createUniswapV4Evm, executeAbi, permitAbi, poolComponents, quoteAbi, v4DeadlineSeconds,
  type UniswapV4TransactionKind} from "./evm.js";
import {deriveUniswapV4PoolId, nativeV4Currency, uniswapV4PoolKeySchema} from "./identity.js";
import {uniswapV4QuotedAmountSchema, v4DeadlineInstant} from "./values.js";

const deployment = ethereumV4Execution;
const pool = ethereumEthUsdcPool;
const command = "0x10";
const fixedSettle = [{type:"address"}, {type:"uint256"}, {type:"bool"}] as const;
const cappedSettle = [{type:"address"}, {type:"uint256"}] as const;
const take = [{type:"address"}, {type:"address"}, {type:"uint256"}] as const;
const actionsAndInputs = [{type:"bytes"}, {type:"bytes[]"}] as const;

const swapParameters = (exactInput: boolean) => [{type:"tuple", components: [
  {name:"poolKey", type:"tuple", components:poolComponents}, {name:"zeroForOne", type:"bool"},
  {name:exactInput ? "amountIn" : "amountOut", type:"uint128"},
  {name:exactInput ? "amountOutMinimum" : "amountInMaximum", type:"uint128"},
  {name:"hookData", type:"bytes"},
]}];

const checkAmount = (raw: string): bigint => BigInt(uniswapV4QuotedAmountSchema.parse(raw));
const abiAmount = (value: unknown) => {
  if (typeof value !== "bigint" || value < 0n) throw new TypeError("Invalid Ethereum swap ABI amount.");
  return value.toString();
};
const abiAddress = (value: unknown) => parseEvmAddress(typeof value === "string" ? value.toLowerCase() : value);
const selectorOf = (signature: string) => keccak256FromUtf8(signature).slice(0,10);

type NativeCall = Readonly<{kind: UniswapV4TransactionKind; to: EvmAddress; value: string; data: HexBytes}>;
type CallBytes = Omit<NativeCall, "kind">;

export function createEthereumV4Evm(codec: EvmAbiCodec) {
  const common = createUniswapV4Evm(codec);
  function build(effect: UniswapV4ExpectedEffect): NativeCall {
    if (effect.kind !== "swap") {
      if (!isEthereumV4Approval(effect) ||
          checkAmount(effect.allowance) === 0n) throw new TypeError("Unexpected Ethereum allowance.");
      const amount = BigInt(effect.allowance);
      return effect.kind === "erc20_approval"
        ? {kind:effect.kind, to:effect.token, value:"0", data:codec.encodeErc20("approve",[effect.spender, amount])}
        : {kind:effect.kind, to:deployment.permit2, value:"0", data:codec.encodeFunction(permitAbi,"approve",
          [effect.token, effect.spender, amount, v4DeadlineSeconds(effect.expiration)])};
    }
    const exactInput = effect.basis === "sent";
    const nativeInput = effect.tokenIn === nativeV4Currency;
    const input = checkAmount(effect.input.amount);
    const output = checkAmount(effect.output.amount);
    if (effect.router !== deployment.router || effect.poolId !== pool.poolId || effect.payer !== effect.recipient ||
        effect.tokenIn !== (nativeInput ? nativeV4Currency : ethereumUsdc.address) ||
        effect.tokenOut !== (nativeInput ? ethereumUsdc.address : nativeV4Currency) ||
        input === 0n || (!exactInput && output === 0n) ||
        effect.input.relation !== (exactInput ? "equal" : "at_most") ||
        effect.output.relation !== (exactInput ? "at_least" : "equal")) throw new TypeError("Unexpected Ethereum swap effect.");
    const fixedInput = exactInput || nativeInput;
    const refund = nativeInput && !exactInput;
    const recipient = "0x0000000000000000000000000000000000000001";
    const swap = codec.encodeParameters(swapParameters(exactInput), [{
      poolKey:pool.poolKey, zeroForOne:nativeInput,
      [exactInput ? "amountIn" : "amountOut"]:exactInput ? input : output,
      [exactInput ? "amountOutMinimum" : "amountInMaximum"]:exactInput ? output : input, hookData:"0x",
    }]);
    const settlement = codec.encodeParameters(fixedInput ? fixedSettle : cappedSettle,
      fixedInput ? [effect.tokenIn, input, true] : [effect.tokenIn, input]);
    const collection = codec.encodeParameters(take,[effect.tokenOut, recipient, exactInput ? 0n : output]);
    const params = [swap, settlement, collection];
    if (refund) params.push(codec.encodeParameters(take,[nativeV4Currency, recipient, 0n]));
    const actions = "0x" + (exactInput ? "06" : "08") + (fixedInput ? "0b" : "0c") + "0e" + (refund ? "0e" : "");
    const inner = codec.encodeParameters(actionsAndInputs,[actions,params]);
    return {kind:"swap", to:deployment.router, value:nativeInput ? effect.input.amount : "0",
      data:codec.encodeFunction(executeAbi,"execute",[command,[inner],v4DeadlineSeconds(effect.deadline)])};
  }
  function decode(call: CallBytes, sender: EvmAddress): {conditions: UniswapV4ExpectedEffect; terms?: NativeSwapReceipt["terms"]} {
    if (call.data.length > 2 + exchangeLimits.privateRequestUtf8Bytes*2) throw new TypeError("Ethereum call exceeds its decoding limit.");
    const args = parseHexBytes("0x"+call.data.slice(10));
    const selector = call.data.slice(0,10);
    let effect: UniswapV4ExpectedEffect;
    let terms: NativeSwapReceipt["terms"] | undefined;
    if (call.to === deployment.router && selector === selectorOf("execute(bytes,bytes[],uint256)")) {
      const [cmd, inputs, deadline] = codec.decodeParameters(executeAbi[0].inputs,args);
      if (cmd !== command || !Array.isArray(inputs) || inputs.length !== 1) throw new TypeError("Unexpected Router commands.");
      const [actions,params] = codec.decodeParameters(actionsAndInputs,parseHexBytes(inputs[0]));
      if (typeof actions !== "string" || !/^0x(?:060b0e|080b0e0e|080c0e)$/.test(actions) || !Array.isArray(params)) {
        throw new TypeError("Unexpected Ethereum swap actions.");
      }
      const exactInput = actions.startsWith("0x06");
      const [decoded] = codec.decodeParameters(swapParameters(exactInput),parseHexBytes(params[0]));
      if (typeof decoded !== "object" || decoded === null) throw new TypeError("Invalid swap parameters.");
      const fields = decoded as Record<string, unknown>;
      const key = fields["poolKey"] as Record<string,unknown>;
      const poolKey = uniswapV4PoolKeySchema.parse({...key,currency0:abiAddress(key["currency0"]),
        currency1:abiAddress(key["currency1"]),hooks:abiAddress(key["hooks"])});
      if (deriveUniswapV4PoolId(poolKey) !== pool.poolId || fields["hookData"] !== "0x" || typeof fields["zeroForOne"] !== "boolean") {
        throw new TypeError("Unexpected Ethereum pool, hooks, or currency direction.");
      }
      const nativeInput = fields["zeroForOne"];
      effect = uniswapV4ExpectedEffectSchema.parse({
        kind:"swap", router:deployment.router, poolId:pool.poolId, basis:exactInput ? "sent" : "received",
        payer:sender, recipient:sender, tokenIn:nativeInput ? nativeV4Currency : ethereumUsdc.address,
        tokenOut:nativeInput ? ethereumUsdc.address : nativeV4Currency,
        input:{ relation:exactInput ? "equal" : "at_most", amount:abiAmount(exactInput ? fields["amountIn"] : fields["amountInMaximum"]) },
        output:{ relation:exactInput ? "at_least" : "equal", amount:abiAmount(exactInput ? fields["amountOutMinimum"] : fields["amountOut"]) },
        deadline:parseUtcTimestamp(v4DeadlineInstant(abiAmount(deadline))),
      });
      terms = nativeInput ? {kind:exactInput ? "prepaid" : "pool_refund", refundRecipient:sender} : {kind:"payout",route:"direct"};
    } else if (call.to === ethereumUsdc.address && selector === selectorOf("approve(address,uint256)")) {
      const [spender,amount] = codec.decodeParameters(cappedSettle,args);
      effect = uniswapV4ExpectedEffectSchema.parse({kind:"erc20_approval",token:call.to,spender:abiAddress(spender),
        allowance:abiAmount(amount),expiration:"none"});
    } else if (call.to === deployment.permit2 && selector === selectorOf("approve(address,address,uint160,uint48)")) {
      const [token,spender,amount,expiry] = codec.decodeParameters(permitAbi[0].inputs,args);
      if (typeof expiry !== "number" || !Number.isSafeInteger(expiry) || expiry < 0) throw new TypeError("Invalid Permit2 expiry.");
      effect = uniswapV4ExpectedEffectSchema.parse({kind:"permit2_approval",token:abiAddress(token),spender:abiAddress(spender),
        allowance:abiAmount(amount),expiration:parseUtcTimestamp(v4DeadlineInstant(String(expiry)))});
    } else throw new TypeError("Call is outside the qualified Ethereum Router profile.");
    const canonical = build(effect);
    if (call.value !== canonical.value || call.data !== canonical.data || call.to !== canonical.to) {
      throw new TypeError("Execution bytes differ from supported Ethereum conditions.");
    }
    return deepFreezeValue({conditions:effect,...(terms === undefined ? {} : {terms})});
  }

  return Object.freeze({
    decode,
    decodeCall: (call: CallBytes, sender: EvmAddress) => decode(call,sender).conditions,
    createCall: (intent: EthereumExchangeIntent, kind: UniswapV4TransactionKind) => build(describeEthereumV4Effect(intent,kind)),
    quote(intent: EthereumExchangeIntent) {
      describeEthereumV4Effect(intent,"swap");
      return codec.encodeFunction(quoteAbi,intent.basis === "sent" ? "quoteExactInputSingle" : "quoteExactOutputSingle",[{
        poolKey:pool.poolKey, zeroForOne:intent.input.token === nativeV4Currency,
        exactAmount:checkAmount(intent.basis === "sent" ? intent.input.raw : intent.output.raw),hookData:"0x",
      }]);
    },
    slot0: () => common.slot0(pool.poolId),
    decodeSlot0: common.decodeSlot0,
    decodeQuote: common.decodeQuote,
    erc20Allowance: (account: EvmAddress, spender = deployment.permit2) => common.erc20Allowance(account,spender),
    permitAllowance: (account: EvmAddress, token: EvmAddress, spender = deployment.router) => common.permitAllowance(account,token,spender),
    decodePermitAllowance: common.decodePermitAllowance,
  });
}
