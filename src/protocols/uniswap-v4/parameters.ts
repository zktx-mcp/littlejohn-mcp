import { deepFreezeValue } from "../../core/client.js";
import type { EvmChainId } from "../../evm/identities.js";
import { ethereumMainnetId, productChainId } from "../../registry/client.js";
import { exchangeActionContracts } from "../../review/action-contracts.js";
import { ethereumV4Execution, uniswapV4RouterVersion } from "./deployment.js";

type Parameter = readonly [string, string, string, string, string];

const envelope = [
  ["chainId", "chainId", "CAIP-2 / EIP-155", "selected deployment", "Required exact deployment chain; encoded as a JSON-RPC quantity."],
  ["account", "from / payerIsUser", "canonical EVM address", "selected account plus current session", "Required exact admitted account; no conversion."],
  ["fees", "maxFeePerGas / maxPriorityFeePerGas", "uint256 wei per gas", "user-selected", "Both required; priority cap cannot exceed fee cap; exact integer encoding."],
  ["gasLimit", "gas", "positive uint256 gas", "user-selected or labelled RPC estimate proposal", "Required; current simulation must fit it; fees-only replacement preserves the original gas."],
  ["nonce", "nonce", "uint256 account nonce", "current confirmed and pending RPC observations", "Ordinary request requires clear dependencies; replacement preserves the observed next confirmed nonce."],
  ["type / accessList", "type / accessList", "EIP-2718 type / access list", "protocol-required", "Type 2 and an empty access list."],
] as const;
const zeroValue = ["value", "value", "wei", "protocol-required", "Zero native value."] as const;
const swap = [
  ["poolId", "PoolKey", "canonical currencies, uint24 fee, int24 tickSpacing, hooks address", "user-selected admitted market and current chain", "Complete PoolKey and derived ID must agree; only the zero-hook profile is admitted."],
  ["input / output", "amountIn / amountOut / amountInMaximum / amountOutMinimum", "raw currency integers", "user-selected quantities with verified units", "Exact conversion without rounding and admission to the supported swap integer range."],
  ["recipient", "TAKE recipient / caller sentinel", "canonical EVM address", "explicitly confirmed account", "The decoded recipient must equal the sender."],
  ["deadline", "execute.deadline", "uint256 Unix seconds", "user-selected", "Required whole-second UTC instant; conversion is exact."],
] as const;
const approval = [
  ["allowance", "approve.amount", "raw token integer", "reviewed maximum input need", "ERC-20 uint256 or Permit2 uint160; no rounding or implicit unlimited allowance."],
] as const;
const permitExpiration = ["expiration", "Permit2 approve.expiration", "uint48 Unix seconds", "reviewed user deadline", "Required exact conversion for Permit2."] as const;

function actionProfiles(
  chainId: EvmChainId, routerVersion: string, inputAsset: string,
  sentMapping: readonly Parameter[], receivedMapping: readonly Parameter[],
) {
  const approvalParameters = [...envelope, zeroValue, ...approval];
  return [
    { chainId, contract: exchangeActionContracts.sent, nativeOperation: "SWAP_EXACT_IN_SINGLE", nativeVersion: routerVersion, parameters: deepFreezeValue([...envelope, ...swap, ...sentMapping]) },
    { chainId, contract: exchangeActionContracts.received, nativeOperation: "SWAP_EXACT_OUT_SINGLE", nativeVersion: routerVersion, parameters: deepFreezeValue([...envelope, ...swap, ...receivedMapping]) },
    { chainId, contract: exchangeActionContracts.erc20, nativeOperation: "IERC20.approve", nativeVersion: "ERC-20", parameters: deepFreezeValue([
      ...approvalParameters, ["token / spender", "approve(spender, amount)", "canonical EVM addresses", inputAsset, "Send the call to the input token; the spender must be the registered Permit2."],
    ]) },
    { chainId, contract: exchangeActionContracts.permit2, nativeOperation: "IAllowanceTransfer.approve", nativeVersion: "Permit2", parameters: deepFreezeValue([
      ...approvalParameters, ["token / spender", "approve(token, spender, amount, expiration)", "canonical EVM addresses", inputAsset, "Send the call to Permit2; the spender must be the registered Router."], permitExpiration,
    ]) },
  ];
}

const robinhoodSwapParameters = [
  zeroValue,
  ["inputRelation", "SETTLE / SETTLE_ALL", "raw input units", "reviewed input relation", "Fixed settlement enforces equality; full debt settlement enforces the selected cap."],
  ["outputRelation", "TAKE / TAKE_ALL", "raw output units", "reviewed output relation", "Fixed collection enforces equality; full collection enforces the selected minimum."],
  ["minHopPriceX36 / hookData", "minHopPriceX36 / hookData", "uint256 / bytes", "protocol-required", "Zero hop-price floor and empty hook data."],
] as const;
const ethereumHookData = ["hookData", "hookData", "bytes", "protocol-required", "Empty hook data."] as const;

export const uniswapV4ActionProfiles = Object.freeze([
  ...actionProfiles(productChainId, uniswapV4RouterVersion, "admitted Robinhood input token",
    robinhoodSwapParameters, robinhoodSwapParameters),
  ...actionProfiles(ethereumMainnetId, ethereumV4Execution.routerVersion, "verified Ethereum USDC input", [
    ethereumHookData,
    ["value", "value", "wei", "reviewed input", "ETH input sends the exact input amount; USDC input sends zero."],
    ["inputRelation", "SETTLE", "raw input units", "reviewed exact input", "Settle the entire specified input."],
    ["outputRelation", "TAKE", "raw output units", "reviewed minimum output", "Take the full credit after the swap enforces the minimum."],
  ], [
    ethereumHookData,
    ["value", "value", "wei", "reviewed input cap", "ETH input sends the maximum spend; USDC input sends zero."],
    ["inputRelation", "SETTLE / SETTLE_ALL", "raw input units", "reviewed maximum input", "Deposit the native cap with SETTLE, or settle the USDC debt up to the cap with SETTLE_ALL."],
    ["outputRelation", "TAKE", "raw output units", "reviewed exact output", "Take the specified output amount."],
    ["refundRecipient", "TAKE", "native wei / caller sentinel", "native input and reviewed account", "For ETH input, return the remaining PoolManager ETH credit directly to the sender."],
  ]),
].map(profile => Object.freeze(profile)));
