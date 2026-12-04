import {canFundDynamicFeeRequest, type DynamicFeeTransactionCall} from "../evm/transaction-request.js";
import type {TransactionChainReadPort} from "../chain/transaction-reads.js";
import {isRpcExecutionRevertedError} from "../chain/index.js";
import type {EvmAddress} from "../evm/identities.js";
import type { PinnedEvmReadPort } from "../chain/index.js";
import type { ChainInvocationContext } from "../chain/invocation-lifecycle.js";
import type { CanonicalBlock } from "../chain/canonical-block.js";
import { selectTransactionContractFacts } from "../intelligence/transaction-facts.js";
import { uniswapV4RequiredContractFunctions, uniswapV4ContractRoles } from "../protocols/uniswap-v4/contract-profile.js";
import { ExchangeError } from "./errors.js";

export const readTransactionContractFacts = async (
  reads: PinnedEvmReadPort,
  context: ChainInvocationContext,
  block: CanonicalBlock,
  targets: readonly Readonly<{ role: typeof uniswapV4ContractRoles[number]; target: EvmAddress }>[],
) => {
  const selected = [];
  let previous = -1;
  for (const { role, target } of targets) {
    const ordinal = uniswapV4ContractRoles.indexOf(role);
    if (ordinal <= previous) throw new TypeError("Transaction contract roles are not canonical.");
    previous = ordinal;
    const execution = await reads.inspectContractExecution(context, block, target);
    const value = selectTransactionContractFacts(execution, uniswapV4RequiredContractFunctions[role]);
    if (value.facts.functionStatus !== "declared" ||
        (value.facts.controls.paused.status === "observed" && value.facts.controls.paused.value)) {
      throw new ExchangeError("exchange_contract_unavailable");
    }
    selected.push({ role, ...value });
  }
  return selected;
};

export const estimateExchangeGasLimit = async (
  transactions: TransactionChainReadPort, context: ChainInvocationContext, block: CanonicalBlock,
  call: DynamicFeeTransactionCall, nativeBalance: string, selectedLimit?: string,
): Promise<string> => {
  if (selectedLimit !== undefined && !canFundDynamicFeeRequest(nativeBalance, call.value, selectedLimit, call.maxFeePerGas)) {
    throw new ExchangeError("exchange_conditions_unmet");
  }
  let estimate: string;
  try { estimate = await transactions.estimateGas(context, block, call); }
  catch (error) {
    if (isRpcExecutionRevertedError(error)) throw new ExchangeError("exchange_execution_reverted");
    throw error;
  }
  const limit = selectedLimit ?? estimate;
  if (BigInt(estimate) > BigInt(limit) || (selectedLimit === undefined && !canFundDynamicFeeRequest(nativeBalance, call.value, limit, call.maxFeePerGas))) {
    throw new ExchangeError("exchange_conditions_unmet");
  }
  return limit;
};
